import request from 'supertest';
import { ThrottlerModule } from '@nestjs/throttler';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { bootTestApp, TestApp } from './helpers/replset';

const DEV_CODE = '123456'; // SMS_PROVIDER=none

describe('Phone-number change (e2e)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        // In-memory counters, so the real limit applies and leaves no keys.
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
        AuthModule,
      ],
      env: { SMS_PROVIDER: 'none' },
    });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  const post = (path: string, body: object, token?: string) => {
    const req = request(t.app.getHttpServer()).post(path);
    if (token) void req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };

  async function login(phoneNumber: string): Promise<string> {
    await post('/auth/send-otp', { phoneNumber }).expect(200);
    const res = await post('/auth/verify-otp', {
      phoneNumber,
      code: DEV_CODE,
    }).expect(200);
    return res.body.data.accessToken as string;
  }

  it('moves the account to the new number and logs out the other phone', async () => {
    const otherPhone = await login('+966500000101');
    const token = await login('+966500000101');
    const newPhoneNumber = '+966500000102';

    await post('/auth/change-phone/send-otp', { newPhoneNumber }, token).expect(
      200,
    );
    const res = await post(
      '/auth/change-phone/verify',
      { newPhoneNumber, code: DEV_CODE },
      token,
    ).expect(200);

    expect(res.body.data.user.phoneNumber).toBe(newPhoneNumber);
    expect(res.body.data.user.password).toBeUndefined();
    const me = await request(t.app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${res.body.data.accessToken}`)
      .expect(200);
    expect(me.body.data.phoneNumber).toBe(newPhoneNumber);
    await request(t.app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${otherPhone}`)
      .expect(401);
  });

  it('needs a logged-in user', async () => {
    const newPhoneNumber = '+966500000103';
    await post('/auth/change-phone/send-otp', { newPhoneNumber }).expect(401);
    await post('/auth/change-phone/verify', {
      newPhoneNumber,
      code: DEV_CODE,
    }).expect(401);
  });

  it('blocks code guessing after 10 tries a minute, per user', async () => {
    const guesser = await login('+966500000104');
    const other = await login('+966500000105');
    const guess = (token: string) =>
      post(
        '/auth/change-phone/verify',
        { newPhoneNumber: '+966500000106', code: '000000' },
        token,
      );

    for (let i = 0; i < 10; i++) await guess(guesser).expect(400);
    await guess(guesser).expect(429);
    await guess(other).expect(400);
  });
});
