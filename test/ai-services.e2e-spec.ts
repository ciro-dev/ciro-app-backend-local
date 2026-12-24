import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Model } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AiServiceChecks } from '../src/modules/ai-services/ai-service-checks.service';
import { AiServiceRouter } from '../src/modules/ai-services/ai-service-router.service';
import { AI_SERVICES } from '../src/modules/ai-services/ai-services.catalog';
import { AiServicesModule } from '../src/modules/ai-services/ai-services.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { setUserRole } from '../src/scripts/user-role';
import { bootTestApp, TEST_ADMIN_KEY, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

interface ServiceBody {
  service: string;
  option: string;
  fallback: string | null;
  testOption: string | null;
  testUsers: string[];
  version: number;
  updatedBy: string | null;
  allowed: Record<'option' | 'fallback' | 'testOption', string[]>;
}

/** Super admins change the AI services without a deploy (Tasks 5 and 6). */
describe('AI services admin routes (e2e)', () => {
  let t: TestApp;
  let admin: TestUser;
  let user: TestUser;
  let users: Model<UserDocument>;
  const liveCheck = jest.fn<Promise<void>, [string]>();

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }]),
        AuthModule,
        AiServicesModule,
      ],
      // The routes stay closed with `none`. No message is sent in this test.
      env: { SMS_PROVIDER: 'none', MODERATION_PROVIDER: 'sightengine' },
    });
    process.env.SMS_PROVIDER = 'http';
    t.app.get(AiServiceChecks).register(AI_SERVICES, liveCheck);
    users = t.app.get<Model<UserDocument>>(getModelToken(User.name));
    admin = await createUser(t.app, 'Admin');
    user = await createUser(t.app, 'User');
    await setUserRole(users, 'http', 'grant', admin.phoneNumber);
  }, 120_000);

  beforeEach(() => liveCheck.mockReset().mockResolvedValue(undefined));

  afterAll(async () => {
    delete process.env.MODERATION_PROVIDER;
    await t?.close();
  });

  const http = () => request(t.app.getHttpServer());
  const read = async (service: string): Promise<ServiceBody> => {
    const response = await http()
      .get('/admin/ai-services')
      .set(admin.auth)
      .expect(200);
    const { items } = (response.body as { data: { items: ServiceBody[] } })
      .data;
    return items.find((item) => item.service === service) as ServiceBody;
  };
  const patch = (service: string, body: object, as = admin) =>
    http().patch(`/admin/ai-services/${service}`).set(as.auth).send(body);

  it('starts with a record per service, seeded from the old variable', async () => {
    const response = await http()
      .get('/admin/ai-services')
      .set(admin.auth)
      .expect(200);
    const { items } = (response.body as { data: { items: ServiceBody[] } })
      .data;
    expect(
      items.map(({ service, option, version }) => [service, option, version]),
    ).toEqual([
      ['call_captions', 'google-standard', 1],
      ['call_voice', 'google-standard', 1],
      ['talk_translate', 'google-standard', 1],
      ['reels_moderation', 'sightengine', 1],
    ]);
    expect(items[1].allowed).toEqual({
      option: ['google-standard', 'gemini-live'],
      fallback: ['google-standard', 'gemini-live'],
      testOption: ['google-standard', 'google-plus', 'gemini-live'],
    });
  });

  const ROUTES = [
    ['get', '/admin/ai-services'],
    ['patch', '/admin/ai-services/call_voice'],
    ['post', '/admin/ai-services/call_voice/check'],
    ['get', '/admin/ai-services/call_voice/history'],
  ] as const;

  it.each(ROUTES)(
    '%s %s refuses a normal user and the shared admin key',
    async (method, path) => {
      await http()[method](path).set(user.auth).expect(403);
      await http()[method](path).set('x-admin-key', TEST_ADMIN_KEY).expect(401);
      await http()
        [method](path)
        .set(user.auth)
        .set('x-admin-key', TEST_ADMIN_KEY)
        .expect(403);
      await http()[method](path).expect(401);
    },
  );

  it('puts two test accounts on Gemini, as in the plan', async () => {
    const { version } = await read('call_voice');
    const testUsers = [admin.id, user.id];
    const response = await patch('call_voice', {
      testOption: 'gemini-live',
      testUsers,
      version,
    }).expect(200);
    expect((response.body as { data: ServiceBody }).data).toMatchObject({
      service: 'call_voice',
      option: 'google-standard',
      fallback: null,
      testOption: 'gemini-live',
      testUsers,
      version: version + 1,
      updatedBy: admin.id,
    });
    expect(liveCheck.mock.calls).toEqual([['gemini-live']]);

    // Counts at once on this server.
    const router = t.app.get(AiServiceRouter);
    await expect(router.resolve('call_voice', user.id)).resolves.toMatchObject({
      option: 'gemini-live',
      isTestUser: true,
    });
    await expect(
      router.resolve('call_voice', 'someone'),
    ).resolves.toMatchObject({ option: 'google-standard' });

    const history = await http()
      .get('/admin/ai-services/call_voice/history')
      .set(admin.auth)
      .expect(200);
    const { items } = (history.body as { data: { items: object[] } }).data;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      version: version + 1,
      changedBy: admin.id,
      before: { testOption: null, testUsers: [] },
      after: { testOption: 'gemini-live', testUsers },
    });
  });

  it('refuses an old version with 409', async () => {
    const { version } = await read('call_captions');
    const change = { option: 'gemini-live', version };
    await patch('call_captions', change).expect(200);
    await patch('call_captions', change).expect(409);
    // Two admins at the same moment: one wins.
    const next = version + 1;
    const statuses = await Promise.all(
      ['google-standard', 'google-standard'].map(
        async (option) =>
          (await patch('call_captions', { option, version: next })).status,
      ),
    );
    expect(statuses.sort()).toEqual([200, 409]);
    expect((await read('call_captions')).version).toBe(next + 1);
  });

  it('saves nothing when the live check fails, and says why', async () => {
    const before = await read('talk_translate');
    liveCheck.mockRejectedValue(new Error('Gemini: Permission denied'));
    const response = await patch('talk_translate', {
      option: 'gemini-live',
      version: before.version,
    }).expect(422);
    expect(JSON.stringify(response.body)).toContain('Permission denied');
    expect(await read('talk_translate')).toEqual(before);
  });

  it.each([
    ['only for test users', { option: 'google-plus' }],
    ['not on the list', { option: 'gpt' }],
    ['an option is required', { option: null }],
    ['same as the option', { fallback: 'google-standard' }],
    ['not a user ID', { testUsers: ['not-an-id'] }],
    ['comes from the token', { updatedBy: '6b29375600000000000000aa' }],
  ])('refuses a change: %s, %j', async (_why, change) => {
    const { version } = await read('talk_translate');
    await patch('talk_translate', { ...change, version }).expect(400);
    await patch('talk_translate', change).expect(400);
  });

  it('answers 404 for an unknown service', async () => {
    await patch('call_video', { version: 1 }).expect(404);
  });

  it('clears the test option with null', async () => {
    const { version } = await read('call_voice');
    const response = await patch('call_voice', {
      testOption: null,
      testUsers: [],
      version,
    }).expect(200);
    expect((response.body as { data: ServiceBody }).data).toMatchObject({
      testOption: null,
      testUsers: [],
    });
  });

  it('tests an option without saving it', async () => {
    const check = (option: string) =>
      http()
        .post('/admin/ai-services/talk_translate/check')
        .set(admin.auth)
        .send({ option });
    const before = await read('talk_translate');
    const ok = await check('google-plus').expect(200);
    expect((ok.body as { data: object }).data).toMatchObject({
      option: 'google-plus',
      ok: true,
      reason: null,
    });
    liveCheck.mockRejectedValue(new Error('No voice'));
    const failed = await check('gemini-live').expect(200);
    expect((failed.body as { data: object }).data).toMatchObject({
      ok: false,
      reason: 'No voice',
    });
    await check('stub').expect(400);
    expect(await read('talk_translate')).toEqual(before);
  });

  it('never lets production use the stub', async () => {
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const { version, allowed } = await read('reels_moderation');
      expect(allowed.option).toEqual(['sightengine']);
      await patch('reels_moderation', { option: 'stub', version }).expect(400);
      await patch('reels_moderation', { testOption: 'stub', version }).expect(
        400,
      );
    } finally {
      process.env.NODE_ENV = nodeEnv;
    }
    const { version } = await read('reels_moderation');
    await patch('reels_moderation', { option: 'stub', version }).expect(200);
    // Not as a fallback, in any environment.
    await patch('reels_moderation', {
      option: 'sightengine',
      fallback: 'stub',
      version: version + 1,
    }).expect(400);
  });

  it('takes no role from an API request', async () => {
    await http()
      .put('/users/me')
      .set(user.auth)
      .send({ name: 'User', role: 'super_admin' })
      .expect(400);
    const saved = await users.findById(user.id).select('+role');
    expect(saved?.role).toBe('user');
  });

  it('never shows the role', async () => {
    const me = await http().get('/users/me').set(admin.auth).expect(200);
    expect(JSON.stringify(me.body)).not.toContain('super_admin');
  });

  it('closes at once for an admin who lost the role', async () => {
    await setUserRole(users, 'http', 'remove', admin.phoneNumber);
    await http().get('/admin/ai-services').set(admin.auth).expect(403);
    await setUserRole(users, 'http', 'grant', admin.phoneNumber);
    await http().get('/admin/ai-services').set(admin.auth).expect(200);
  });

  it('is closed where every login code is known', async () => {
    process.env.SMS_PROVIDER = 'none';
    try {
      await http().get('/admin/ai-services').set(admin.auth).expect(403);
    } finally {
      process.env.SMS_PROVIDER = 'http';
    }
  });
});
