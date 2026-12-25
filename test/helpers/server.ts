import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'crypto';
import Redis from 'ioredis';
import { mkdtempSync, rmSync } from 'fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { tmpdir } from 'os';
import { join } from 'path';
import { configureApp } from '../../src/configure-app';
import { startReplSet, TEST_ADMIN_KEY, TEST_JWT_SECRET } from './replset';

export interface TestServer {
  app: NestExpressApplication;
  replSet: MongoMemoryReplSet;
  redis: Redis;
  close: () => Promise<void>;
}

/** Every setting that production needs, with invented values. */
export function productionEnv(): Record<string, string> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    NODE_ENV: 'production',
    JWT_SECRET: TEST_JWT_SECRET,
    ADMIN_API_KEY: TEST_ADMIN_KEY,
    LIVEKIT_API_KEY: 'key',
    LIVEKIT_API_SECRET: 'secret',
    LIVEKIT_WS_URL: 'wss://livekit.example.test',
    SMS_PROVIDER: 'taqnyat',
    SMS_API_KEY: 'key',
    SMS_SENDER_ID: 'Ciro',
    // Nothing listens there, so a test can never send a real SMS.
    SMS_ENDPOINT_URL: 'http://127.0.0.1:9',
    FRONTEND_URL: 'https://admin.example.test',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 'demo',
      client_email: 'demo@demo.iam.gserviceaccount.com',
      private_key: privateKey,
    }),
    SIGHTENGINE_API_USER: 'user',
    SIGHTENGINE_API_SECRET: 'secret',
  };
}

/**
 * Takes an empty Redis database for one test server: 15, or a lower one when
 * another test is using it.
 */
async function claimRedisDatabase(): Promise<{ redis: Redis; url: string }> {
  const url = new URL(process.env.REDIS_URL || 'redis://localhost:6379');
  for (let database = 15; database > 0; database--) {
    url.pathname = `/${database}`;
    const redis = new Redis(url.href);
    const lock = await redis.set('server-test', process.pid, 'EX', 600, 'NX');
    if (lock && (await redis.dbsize()) === 1) return { redis, url: url.href };
    if (lock) await redis.del('server-test');
    redis.disconnect();
  }
  throw new Error('This test needs an empty Redis database.');
}

/**
 * Starts the real server: the whole AppModule with the setup of main.ts.
 * It runs in an empty folder, so it neither reads the developer's `.env` nor
 * writes to `uploads`, and in an empty Redis database, which it empties again
 * at the end.
 */
export async function bootServer(
  env: Record<string, string>,
): Promise<TestServer> {
  const { redis, url } = await claimRedisDatabase();
  const replSet = await startReplSet();
  const before = { env: { ...process.env }, folder: process.cwd() };
  const folder = mkdtempSync(join(tmpdir(), 'ciro-server-'));
  process.chdir(folder);
  Object.assign(process.env, env, {
    REDIS_URL: url,
    MONGODB_URI: replSet.getUri('server'),
    MONGODB_URI_REPLICA: replSet.getUri('server'),
  });

  // Loaded here because the module list depends on the settings.
  const { AppModule } = jest.requireActual<
    typeof import('../../src/app.module.js')
  >('../../src/app.module');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    rawBody: true,
  });
  configureApp(app);
  await app.listen(0, '127.0.0.1');

  return {
    app,
    replSet,
    redis,
    close: async () => {
      await app.close();
      await redis.flushdb();
      redis.disconnect();
      await replSet.stop();
      process.chdir(before.folder);
      process.env = before.env;
      rmSync(folder, { recursive: true });
    },
  };
}
