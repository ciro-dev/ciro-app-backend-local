import { getConnectionToken } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import request from 'supertest';
import { HIDDEN_CONTROLLERS } from '../src/hidden-features';
import { TEST_ADMIN_KEY } from './helpers/replset';
import { routesOf } from './helpers/routes';
import { bootServer, productionEnv, TestServer } from './helpers/server';
import { createUser } from './helpers/users';

/** The whole server with production settings, as main.ts starts it. */
describe('Server in production (e2e)', () => {
  let server: TestServer;
  const http = () => request(server.app.getHttpServer());

  beforeAll(async () => {
    server = await bootServer({
      ...productionEnv(),
      MIN_APP_BUILD_IOS: '220',
      REELS_IOS_STORE_URL: 'https://apps.apple.com/app/id1',
    });
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  }, 60_000);

  it('starts, and says that it is healthy', async () => {
    const res = await http().get('/health').expect(200);
    expect(res.body).toMatchObject({ data: { status: 'ok' } });
  });

  // Release review item L1.
  it('tells an app without a login which build it needs', async () => {
    const version = (platform: string) =>
      http().get('/app/version').query({ platform });
    expect((await version('ios').expect(200)).body).toMatchObject({
      data: { minimumBuild: 220, storeUrl: 'https://apps.apple.com/app/id1' },
    });
    expect((await version('android').expect(200)).body).toMatchObject({
      data: { minimumBuild: 0, storeUrl: null },
    });
    await version('windows').expect(400);
    await http().get('/app/version').expect(400);
  });

  // Release review item D8.
  it('invents no people and no reels in an empty database', async () => {
    const database = server.app.get<Connection>(getConnectionToken());
    expect(await database.collection('users').countDocuments()).toBe(0);
    expect(await database.collection('reels').countDocuments()).toBe(0);
  });

  // Release review item S16.
  it('makes an address that guesses the admin key wait', async () => {
    const list = (key: string, address: string) =>
      http()
        .get('/api/reels/moderation/hidden')
        .set('X-Forwarded-For', address)
        .set('x-admin-key', key);

    for (let i = 0; i < 10; i++) {
      await list(`guess-${i}`, '203.0.113.7').expect(401);
    }

    await list(TEST_ADMIN_KEY, '203.0.113.7').expect(429);
    await list(TEST_ADMIN_KEY, '203.0.113.8').expect(200);
  });

  it('has no simulator routes and no password login', async () => {
    await http().post('/dev/wallet/top-up').expect(404);
    await http().post('/auth/register').expect(404);
    await http().post('/auth/login').expect(404);
  });

  // Release review item P13.
  it('hides fuel, the wallet and the kids allowance', async () => {
    const { auth } = await createUser(server.app, 'Anna');
    const hidden = HIDDEN_CONTROLLERS.flatMap(routesOf);
    expect(hidden.length).toBeGreaterThan(50);

    const open: string[] = [];
    for (const { method, path } of hidden) {
      const { status } = await http()
        [
          method.toLowerCase() as 'get'
        ](path.replace(/:\w+/g, '0123456789abcdef01234567'))
        .set(auth);
      if (status !== 404) open.push(`${method} ${path}: ${status}`);
    }
    expect(open).toEqual([]);
  });

  it('still lets people delete their account and see translation minutes', async () => {
    const { auth } = await createUser(server.app, 'Anna');
    const deletion = await http().get('/users/me/deletion').set(auth);
    expect(deletion.body).toMatchObject({
      data: { canDelete: true, blockers: [] },
    });
    await http().get('/translation/packages').set(auth).expect(200);
  });

  it('answers only the dashboard address to other websites', async () => {
    const res = await http()
      .get('/health')
      .set('Origin', 'https://evil.example.test');
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://admin.example.test',
    );
  });

  // Nginx adds the caller's address at the end of X-Forwarded-For.
  it('counts login requests per caller, whatever address the caller invents', async () => {
    const refresh = (forwardedFor: string) =>
      http()
        .post('/auth/refresh')
        .set('X-Forwarded-For', forwardedFor)
        .send({ refreshToken: 'x' });

    for (let i = 0; i < 100; i++) {
      await refresh(`10.0.0.${i}, 203.0.113.7`).expect(401);
    }
    await refresh('10.0.0.200, 203.0.113.7').expect(429);
    await refresh('203.0.113.8').expect(401);
  });

  // Last: it takes a database away.
  it('says that it is unhealthy when MongoDB is gone', async () => {
    await server.replSet.stop({ doCleanup: false });
    const res = await http().get('/health').expect(503);
    expect(res.body).toMatchObject({
      error: 'UNHEALTHY',
      data: { mongodb: false, redis: true },
    });
  }, 20_000);
});
