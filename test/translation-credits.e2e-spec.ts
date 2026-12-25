import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Types, type Model } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { loginOtpKey } from '../src/modules/auth/auth.service';
import { RedisModule } from '../src/modules/redis/redis.module';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntryDocument,
} from '../src/modules/subscriptions/schemas/service-balance-entry.schema';
import { SubscriptionsService } from '../src/modules/subscriptions/subscriptions.service';
import type { EngineCallbacks } from '../src/modules/translation/engines/translation-engine';
import { TranslationEngines } from '../src/modules/translation/engines/translation-engines';
import {
  TranslationUsage,
  TranslationUsageDocument,
  TranslationUsageEndReason,
} from '../src/modules/translation/schemas/translation-usage.schema';
import { BillingTickerService } from '../src/modules/translation/services/billing-ticker.service';
import { TranslationCreditsService } from '../src/modules/translation/services/translation-credits.service';
import { TranslationManagerService } from '../src/modules/translation/services/translation-manager.service';
import { VoiceTranslateService } from '../src/modules/translation/services/voice-translate.service';
import { TranslationModule } from '../src/modules/translation/translation.module';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { setUserRole } from '../src/scripts/user-role';
import { bootTestApp, TEST_ADMIN_KEY, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

const CALL = `call_${'a'.repeat(24)}_${'b'.repeat(24)}`;
/** 100 ms at 16 kHz. */
const CHUNK = Buffer.alloc(3_200);

/** Task 9: one balance per user, for calls and for talk and translate. */
describe('Translation credits (e2e)', () => {
  let t: TestApp;
  let admin: TestUser;
  let users: Model<UserDocument>;
  let entries: Model<ServiceBalanceEntryDocument>;
  let usages: Model<TranslationUsageDocument>;
  let credits: TranslationCreditsService;
  let ticker: BillingTickerService;
  let talk: VoiceTranslateService;

  /** Answers every request with one word, when the input ends. */
  const engine = {
    open: (_options: unknown, on: EngineCallbacks) =>
      Promise.resolve({
        addTarget: () => Promise.resolve(),
        removeTarget: () => Promise.resolve(),
        sendAudio: () => undefined,
        endInput: () => {
          on.onTranslatedText('en', 'Hello', true);
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      }),
  };

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }]),
        AuthModule,
        TranslationModule,
      ],
      env: { SMS_PROVIDER: 'none' },
      override: (builder) =>
        builder
          .overrideProvider(TranslationEngines)
          .useValue({ for: () => engine }),
    });
    // Opens the super admin routes. No message is sent in this test.
    process.env.SMS_PROVIDER = 'http';
    users = t.app.get(getModelToken(User.name));
    entries = t.app.get(getModelToken(ServiceBalanceEntry.name));
    usages = t.app.get(getModelToken(TranslationUsage.name));
    credits = t.app.get(TranslationCreditsService);
    ticker = t.app.get(BillingTickerService);
    talk = t.app.get(VoiceTranslateService);
    admin = await createUser(t.app, 'Admin');
    await setUserRole(users, 'http', 'grant', admin.phoneNumber);
  }, 120_000);

  afterAll(() => t?.close());

  const http = () => request(t.app.getHttpServer());
  const give = (userId: string, seconds: number, as = admin) =>
    http()
      .post('/admin/translation/credits')
      .set(as.auth)
      .send({ userId, seconds });
  const balanceOf = async (user: Pick<TestUser, 'auth'>): Promise<number> => {
    const response = await http()
      .get('/translation/balance')
      .set(user.auth)
      .expect(200);
    return (response.body as { data: { remainingSeconds: number } }).data
      .remainingSeconds;
  };
  const entriesOf = async (userId: string) =>
    (
      await entries
        .find({ userId: new Types.ObjectId(userId) })
        .sort({ _id: 1 })
        .lean()
    ).map(({ reason, units }) => [reason, units]);
  const newUser = async (seconds: number): Promise<TestUser> => {
    const user = await createUser(t.app);
    await give(user.id, seconds).expect(201);
    return user;
  };
  const startCall = (
    user: TestUser,
    speakerId: string,
    onExhausted = jest.fn(),
  ) =>
    ticker.start(
      {
        listenerId: user.id,
        roomId: CALL,
        speakerId,
        targetLanguage: 'en',
        service: 'call_captions',
        option: 'google-standard',
        mode: 'captions',
        usedFallback: () => true,
      },
      { onCreditsLow: jest.fn(), onExhausted },
    );

  /** One press of the talk button. Resolves with the events sent. */
  const press = async (user: TestUser, chunks: number) => {
    const events: [string, object][] = [];
    const over = new Promise<void>((resolve) => {
      const talkRequest = talk.create(
        user.id,
        { requestId: 'same', sourceLanguage: 'ar', targetLanguage: 'en' },
        (event, payload) => events.push([event, payload]),
        resolve,
      );
      void talkRequest.start().then(() => {
        for (let seq = 0; seq < chunks; seq++) talkRequest.audio(seq, CHUNK);
        return talkRequest.stop();
      });
    });
    await over;
    return events;
  };
  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  /** The entry is written just after the request ends. */
  const until = async (isTrue: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await isTrue()); i++) await wait(20);
  };

  it('gives a new account 60 minutes, once', async () => {
    const phoneNumber = '+966511112222';
    const login = async () => {
      await t.redis.set(loginOtpKey(phoneNumber), '123456');
      const response = await http()
        .post('/auth/verify-otp')
        .send({ phoneNumber, code: '123456' });
      expect(response.status).toBeLessThan(300);
      const { data } = response.body as {
        data: { accessToken: string; user: { _id: string } };
      };
      return {
        id: data.user._id,
        auth: { Authorization: `Bearer ${data.accessToken}` },
      };
    };
    const first = await login();
    expect(await balanceOf(first)).toBe(3600);
    const second = await login();
    expect(second.id).toBe(first.id);
    expect(await balanceOf(second)).toBe(3600);
    expect(await entriesOf(first.id)).toEqual([['welcome', 3600]]);
  });

  it('creates no account without its minutes', async () => {
    const phoneNumber = '+966511113333';
    await t.redis.set(loginOtpKey(phoneNumber), '123456');
    const grant = jest
      .spyOn(t.app.get(SubscriptionsService), 'grant')
      .mockRejectedValueOnce(new Error('failed'));
    await http()
      .post('/auth/verify-otp')
      .send({ phoneNumber, code: '123456' })
      .expect(500);
    grant.mockRestore();
    expect(await users.countDocuments({ phoneNumber })).toBe(0);
  });

  it('lets only a super admin add credits', async () => {
    const user = await createUser(t.app);
    await give(user.id, 60, user).expect(403);
    await http()
      .post('/admin/translation/credits')
      .set('x-admin-key', TEST_ADMIN_KEY)
      .send({ userId: user.id, seconds: 60 })
      .expect(401);
    const response = await give(user.id, 60).expect(201);
    expect((response.body as { data: object }).data).toEqual({
      userId: user.id,
      addedSeconds: 60,
      remainingSeconds: 60,
    });
    expect(await entriesOf(user.id)).toEqual([['admin', 60]]);
  });

  it.each([0, -5, 1.5, 1e12, 'many'])('refuses %p seconds', (seconds) =>
    give(admin.id, seconds as number).expect(400),
  );

  it('refuses credits for a user that does not exist', () =>
    give(new Types.ObjectId().toString(), 60).expect(404));

  it('refuses a user without balance in both features', async () => {
    const user = await createUser(t.app);
    await expect(
      t.app
        .get(TranslationManagerService)
        .subscribe(CALL, 'b'.repeat(24), user.id, 'en'),
    ).resolves.toEqual({ status: 'denied', reason: 'insufficient_credits' });
    expect(await press(user, 5)).toEqual([
      ['error', { reason: 'insufficient_credits' }],
    ]);
    expect(await entriesOf(user.id)).toEqual([]);
  });

  it('shares the balance between three speakers and talk and translate', async () => {
    const user = await newUser(100);
    for (const speaker of ['s1', 's2', 's3']) await startCall(user, speaker);
    await wait(3_100);
    // Three seconds of each, before any of it is in the database.
    expect(await balanceOf(user)).toBe(91);
    expect(await entriesOf(user.id)).toEqual([['admin', 100]]);

    // 2.5 seconds of speech while the call goes on.
    const events = await press(user, 25);
    expect(events.map(([event]) => event)).toEqual(['ready', 'text', 'done']);
    for (const speaker of ['s1', 's2', 's3']) {
      await ticker.stop(
        CALL,
        speaker,
        user.id,
        TranslationUsageEndReason.LEFT_CALL,
      );
    }
    await until(async () => (await entriesOf(user.id)).length === 5);
    expect(await entriesOf(user.id)).toEqual(
      expect.arrayContaining([
        ['usage', -3],
        ['usage', -3],
        ['usage', -3],
        ['usage', -3],
      ]),
    );
    expect(await balanceOf(user)).toBe(88);

    const records = await usages
      .find({ listenerId: new Types.ObjectId(user.id) })
      .sort({ _id: 1 })
      .lean();
    expect(
      records.map((r) => [
        r.service,
        r.option,
        r.mode,
        r.usedFallback,
        r.secondsConsumed,
        r.endReason,
      ]),
    ).toEqual([
      ...Array<unknown>(3).fill([
        'call_captions',
        'google-standard',
        'captions',
        true,
        3,
        'left_call',
      ]),
      ['talk_translate', 'google-standard', 'voice', false, 3, 'completed'],
    ]);
  }, 20_000);

  it('gives three speakers one minute together, not one each', async () => {
    const user = await newUser(5);
    const ended = jest.fn();
    for (const speaker of ['s1', 's2', 's3']) {
      await startCall(user, speaker, ended);
    }
    await wait(3_200);
    expect(ended).toHaveBeenCalledTimes(3);
    expect(await balanceOf(user)).toBe(0);
    const used = (await entriesOf(user.id)).slice(1) as [string, number][];
    expect(used.reduce((sum, [, units]) => sum + units, 0)).toBe(-5);
  }, 20_000);

  it('counts minutes added during a call', async () => {
    const user = await newUser(2);
    const ended = jest.fn();
    await startCall(user, 's1', ended);
    await wait(1_100);
    await give(user.id, 60).expect(201);
    await wait(2_000);
    expect(ended).not.toHaveBeenCalled();
    expect(await balanceOf(user)).toBe(59);
    await ticker.stop(CALL, 's1', user.id, TranslationUsageEndReason.LEFT_CALL);
    expect(await balanceOf(user)).toBe(59);
  }, 20_000);

  it('charges each press, also when the app repeats a request ID', async () => {
    const user = await newUser(10);
    await press(user, 20);
    await press(user, 20);
    await until(async () => (await entriesOf(user.id)).length === 3);
    expect(await entriesOf(user.id)).toEqual([
      ['admin', 10],
      ['usage', -2],
      ['usage', -2],
    ]);
  });

  it('ends a press that uses up the balance', async () => {
    const user = await newUser(2);
    const events = await press(user, 40);
    expect(events.at(-1)).toEqual([
      'error',
      { reason: 'insufficient_credits' },
    ]);
    await until(async () => (await entriesOf(user.id)).length === 2);
    expect(await balanceOf(user)).toBe(0);
  });

  it('settles a session that a stopped server left open, once', async () => {
    const user = await newUser(100);
    const session = await credits.open(
      {
        listenerId: user.id,
        roomId: CALL,
        speakerId: 's1',
        targetLanguage: 'en',
        service: 'call_captions',
        option: 'google-standard',
        mode: 'captions',
      },
      () => false,
    );
    await session.use(20);
    expect(await balanceOf(user)).toBe(80);
    await credits.settleAbandoned();
    expect(await entriesOf(user.id)).toEqual([['admin', 100]]);

    await usages.collection.updateOne(
      { _id: new Types.ObjectId(session.id) },
      { $set: { updatedAt: new Date(Date.now() - 3 * 60_000) } },
    );
    await Promise.all([credits.settleAbandoned(), credits.settleAbandoned()]);
    expect(await entriesOf(user.id)).toEqual([
      ['admin', 100],
      ['usage', -20],
    ]);
    expect(await balanceOf(user)).toBe(80);
    const active = await http()
      .get('/translation/sessions/active')
      .set(user.auth)
      .expect(200);
    expect((active.body as { data: unknown[] }).data).toEqual([]);
  });
});
