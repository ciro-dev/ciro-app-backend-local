import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { OpsAlertService } from '../src/common/ops-alert/ops-alert.service';
import { SMS_SENDER } from '../src/common/sms/sms-sender.port';
import { AuthModule } from '../src/modules/auth/auth.module';
import { AuthService } from '../src/modules/auth/auth.service';
import {
  AuthSession,
  AuthSessionDocument,
} from '../src/modules/auth/schemas/auth-session.schema';
import {
  DeviceToken,
  DeviceTokenDocument,
} from '../src/modules/notifications/device-token.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import {
  User,
  UserDocument,
  UserRole,
} from '../src/modules/users/schemas/user.schema';
import { removePasswords } from '../src/scripts/remove-passwords';
import { bootTestApp, TestApp } from './helpers/replset';
import { createUser } from './helpers/users';

const DEV_CODE = '123456'; // SMS_PROVIDER=none

/** Release review items S2, S3, S4 and S14: who gets into an account, and who gets its notifications. */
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

  // S14: the notifications of the first person kept coming to this phone.
  it('links a phone only to the last person who logged in on it', async () => {
    const first = await createUser(t.app, 'First');
    const second = await createUser(t.app, 'Second');
    for (const user of [first, second, second]) {
      await post('/auth/device-token', { token: 'phone', platform: 'fcm' })
        .set(user.auth)
        .expect(204);
    }

    const links = await t.app
      .get<Model<DeviceTokenDocument>>(getModelToken(DeviceToken.name))
      .find({ token: 'phone' });
    expect(links.map((link) => link.userId.toString())).toEqual([second.id]);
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

/** S3: every SMS costs money, and anybody can ask for a login code. */
describe('Login code limits (e2e)', () => {
  let t: TestApp;
  const sms = { send: jest.fn() };
  const alert = jest.fn().mockResolvedValue(undefined);

  beforeEach(async () => {
    sms.send.mockReset().mockResolvedValue(undefined);
    alert.mockClear();
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        AuthModule,
      ],
      env: { SMS_PROVIDER: 'taqnyat', SMS_DAILY_MAX: '1000' },
      override: (builder) =>
        builder
          .overrideProvider(SMS_SENDER)
          .useValue(sms)
          .overrideProvider(OpsAlertService)
          .useValue({ alert }),
    });
  }, 120_000);

  afterEach(async () => {
    await t?.close();
    process.env.SMS_PROVIDER = 'none';
    delete process.env.SMS_DAILY_MAX;
  });

  const sendCode = (phoneNumber: string) =>
    request(t.app.getHttpServer()).post('/auth/send-otp').send({ phoneNumber });

  it('sends one number 3 codes in 10 minutes and 10 in a day', async () => {
    const phoneNumber = '+966500000401';
    for (let i = 0; i < 3; i++) await sendCode(phoneNumber).expect(200);
    await sendCode(phoneNumber).expect(429);
    await sendCode('+966500000402').expect(200);
    expect(sms.send).toHaveBeenCalledTimes(4);

    for (let sent = 3; sent < 10; sent++) {
      await t.redis.del(`sms:10min:${phoneNumber}`); // 10 minutes later
      await sendCode(phoneNumber).expect(200);
    }
    await t.redis.del(`sms:10min:${phoneNumber}`);
    await sendCode(phoneNumber).expect(429);
    expect(await t.redis.ttl(`sms:day:${phoneNumber}`)).toBeGreaterThan(0);
  });

  it('does not count codes that could not be sent', async () => {
    const phoneNumber = '+966500000403';
    sms.send.mockRejectedValue(new Error('provider is down'));
    for (let i = 0; i < 5; i++) await sendCode(phoneNumber).expect(503);
    expect(await t.redis.get('sms:total')).toBe('0');

    sms.send.mockResolvedValue(undefined);
    await sendCode(phoneNumber).expect(200);
  });

  it('sends codes only to the countries we serve', async () => {
    const res = await sendCode('+447700900123').expect(400);
    expect(res.body).toMatchObject({ error: 'SMS_COUNTRY_NOT_SUPPORTED' });
    expect(sms.send).not.toHaveBeenCalled();
  });

  it('stops at the daily maximum, and warns ops once before and once at it', async () => {
    process.env.SMS_DAILY_MAX = '5';
    const codes = () => alert.mock.calls.map(([code]) => code as string);
    for (let i = 1; i <= 5; i++) await sendCode(`+96650000050${i}`).expect(200);
    expect(codes()).toEqual(['SMS_DAILY_MAX_NEAR']);

    await sendCode('+966500000506').expect(503);
    await sendCode('+966500000507').expect(503);
    expect(sms.send).toHaveBeenCalledTimes(5);
    expect(codes()).toEqual(['SMS_DAILY_MAX_NEAR', 'SMS_DAILY_MAX_REACHED']);
  });

  it('limits what one address may ask, also with a new number each time', async () => {
    const number = (i: number) => `+9665000006${String(i).padStart(2, '0')}`;
    for (let i = 0; i < 30; i++) await sendCode(number(i)).expect(200);
    await sendCode(number(30)).expect(429);

    const post = (path: string, body: object) =>
      request(t.app.getHttpServer()).post(path).send(body);
    const guess = { phoneNumber: number(31), code: '000000' };
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      await t.redis.del(`otp-attempts:${number(31)}`); // the limit per number
      statuses.push((await post('/auth/verify-otp', guess)).status);
    }
    expect(statuses.lastIndexOf(401)).toBe(59);
    expect(statuses[60]).toBe(429);
  });
});

/** P15: the people who review the app for the stores cannot receive our SMS. */
describe('Login of the store reviewers (e2e)', () => {
  const REVIEWER = '+966500000701';
  const CODE = '840317';
  let t: TestApp;
  const sms = { send: jest.fn().mockResolvedValue(undefined) };

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        AuthModule,
      ],
      env: {
        SMS_PROVIDER: 'taqnyat',
        REVIEW_PHONE_NUMBER: REVIEWER,
        REVIEW_LOGIN_CODE: CODE,
      },
      override: (builder) => builder.overrideProvider(SMS_SENDER).useValue(sms),
    });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
    process.env.SMS_PROVIDER = 'none';
    delete process.env.REVIEW_PHONE_NUMBER;
    delete process.env.REVIEW_LOGIN_CODE;
  });

  beforeEach(async () => {
    sms.send.mockClear();
    await t.redis.del(`otp-attempts:${REVIEWER}`);
  });

  const sendCode = (phoneNumber: string) =>
    request(t.app.getHttpServer()).post('/auth/send-otp').send({ phoneNumber });
  const logIn = (phoneNumber: string, code: string) =>
    request(t.app.getHttpServer())
      .post('/auth/verify-otp')
      .send({ phoneNumber, code });

  it('needs no SMS, and is not limited like SMS', async () => {
    for (let i = 0; i < 5; i++) {
      await sendCode(REVIEWER).expect(200);
      const res = await logIn(REVIEWER, CODE).expect(200);
      expect(res.body).toMatchObject({
        data: { user: { phoneNumber: REVIEWER } },
      });
    }
    expect(sms.send).not.toHaveBeenCalled();
    expect(await t.redis.get('sms:total')).toBeNull();
  });

  it('confirms the deletion of the account with the same code', async () => {
    await sendCode(REVIEWER).expect(200);
    const res = await logIn(REVIEWER, CODE).expect(200);
    const { data } = res.body as { data: { user: { _id: string } } };
    const caller = { userId: data.user._id };

    const auth = t.app.get(AuthService);
    await auth.sendAccountDeletionOtp(caller);
    expect(sms.send).not.toHaveBeenCalled();
    await expect(
      auth.useAccountDeletionOtp(caller, '000000'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      auth.useAccountDeletionOtp(caller, CODE),
    ).resolves.toBeUndefined();
  });

  it('keeps the limit of 5 tries', async () => {
    await sendCode(REVIEWER).expect(200);
    for (const code of [DEV_CODE, '000000', '840316', '840318', '999999']) {
      await logIn(REVIEWER, code).expect(401);
    }
    await logIn(REVIEWER, CODE).expect(429);
  });

  it('opens no other account with this code', async () => {
    const other = '+966500000702';
    await sendCode(other).expect(200);
    expect(sms.send).toHaveBeenCalledTimes(1);
    await logIn(other, CODE).expect(401);
  });

  it('never opens the account of a super admin', async () => {
    const users = t.app.get<Model<UserDocument>>(getModelToken(User.name));
    const setRole = (role: UserRole) =>
      users.updateOne({ phoneNumber: REVIEWER }, { $set: { role } });
    await sendCode(REVIEWER).expect(200);
    await logIn(REVIEWER, CODE).expect(200);

    await setRole(UserRole.SUPER_ADMIN);
    await sendCode(REVIEWER).expect(200);
    await logIn(REVIEWER, CODE).expect(403);

    await setRole(UserRole.USER);
    await logIn(REVIEWER, CODE).expect(200);
  });
});
