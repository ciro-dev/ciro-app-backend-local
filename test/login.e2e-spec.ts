import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import {
  AuthSession,
  AuthSessionDocument,
} from '../src/modules/auth/schemas/auth-session.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { removePasswords } from '../src/scripts/remove-passwords';
import { bootTestApp, TestApp } from './helpers/replset';
import { createUser } from './helpers/users';

const DEV_CODE = '123456'; // SMS_PROVIDER=none

/** Release review items S2 and S4: what a person without an account can do. */
describe('Login (e2e)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        AuthModule,
      ],
      env: { SMS_PROVIDER: 'none' },
    });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  const post = (path: string, body: object) =>
    request(t.app.getHttpServer()).post(path).send(body);

  it('logs in with the SMS code, once', async () => {
    const phoneNumber = '+966500000301';
    await post('/auth/send-otp', { phoneNumber }).expect(200);

    const res = await post('/auth/verify-otp', {
      phoneNumber,
      code: DEV_CODE,
    }).expect(200);
    expect(res.body).toMatchObject({ data: { user: { phoneNumber } } });

    await post('/auth/verify-otp', { phoneNumber, code: DEV_CODE }).expect(401);
  });

  // S2: anyone could take a phone number with a password and no SMS code.
  it('makes no account with a password', async () => {
    const phoneNumber = '+966500000302';
    const body = { name: 'Attacker', phoneNumber, password: 'password' };

    await post('/auth/register', body).expect(404);
    await post('/auth/login', { phoneNumber, password: 'password' }).expect(
      404,
    );

    const users = t.app.get<Model<UserDocument>>(getModelToken(User.name));
    expect(await users.countDocuments({ phoneNumber })).toBe(0);
  });

  // S4: the number was the Redis key itself, so these overwrote or deleted
  // other data without a login.
  it.each([
    'otp-attempts:+966500000303',
    'bull:payments:meta',
    '+966 50 000 0303',
    '0500000303',
    '+0500000303',
    '+9665',
    '+9665000003031234',
    `+966500000303\n`,
    '',
    { $ne: null },
  ])('refuses %j as a phone number', async (phoneNumber) => {
    const key = typeof phoneNumber === 'string' ? phoneNumber || 'x' : 'x';
    await t.redis.set(key, 'untouched');

    await post('/auth/send-otp', { phoneNumber }).expect(400);
    await post('/auth/verify-otp', { phoneNumber, code: DEV_CODE }).expect(400);

    expect(await t.redis.get(key)).toBe('untouched');
  });

  describe('remove-passwords script', () => {
    it('ends the logins and removes the password of password accounts only', async () => {
      const users = t.app.get<Model<UserDocument>>(getModelToken(User.name));
      const sessions = t.app.get<Model<AuthSessionDocument>>(
        getModelToken(AuthSession.name),
      );
      const withPassword = await createUser(t.app, 'Squatted');
      const smsOnly = await createUser(t.app, 'Normal');
      await users.updateOne(
        { _id: withPassword.id },
        { $set: { password: 'hash', refreshToken: 'old' } },
      );
      for (const { id } of [withPassword, smsOnly]) {
        await sessions.create({
          userId: new Types.ObjectId(id),
          deviceType: 'phone',
          refreshTokenHash: id,
        });
      }
      const activeOf = (id: string) =>
        sessions.countDocuments({
          userId: new Types.ObjectId(id),
          status: 'active',
        });

      await expect(removePasswords(users, sessions, false)).resolves.toMatch(
        /^1 account/,
      );
      expect(await activeOf(withPassword.id)).toBe(1);

      await expect(removePasswords(users, sessions, true)).resolves.toBe(
        'Removed 1 password(s) and ended 1 login(s)',
      );
      const raw = await users.collection.findOne({
        _id: new Types.ObjectId(withPassword.id),
      });
      expect(raw).not.toHaveProperty('password');
      expect(raw).not.toHaveProperty('refreshToken');
      expect(await activeOf(withPassword.id)).toBe(0);
      expect(await activeOf(smsOnly.id)).toBe(1);

      await expect(removePasswords(users, sessions, true)).resolves.toBe(
        'Removed 0 password(s) and ended 0 login(s)',
      );
    });
  });
});
