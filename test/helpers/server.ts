import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'crypto';
import Redis from 'ioredis';
import { mkdtempSync, rmSync } from 'fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { tmpdir } from 'os';
import { join } from 'path';
import { configureApp } from '../../src/configure-app';
import { startReplSet, TEST_ADMIN_KEY } from './replset';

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
    JWT_SECRET: 'server-test-secret-0123456789-abcdef',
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
 * Starts the real server: the whole AppModule with the setup of main.ts.
 * It runs in an empty folder, so it neither reads the developer's `.env` nor
 * writes to `uploads`, and in Redis database 15, which it empties at the end.
 */
export async function bootServer(
  env: Record<string, string>,
): Promise<TestServer> {
  const url = new URL(process.env.REDIS_URL || 'redis://localhost:6379');
  url.pathname = '/15';
  const redis = new Redis(url.href);
  if ((await redis.dbsize()) > 0) {
    redis.disconnect();
    throw new Error('Redis database 15 is in use. This test would empty it.');
  }

  const replSet = await startReplSet();
  const before = { env: { ...process.env }, folder: process.cwd() };
  const folder = mkdtempSync(join(tmpdir(), 'ciro-server-'));
  process.chdir(folder);
  Object.assign(process.env, env, {
    REDIS_URL: url.href,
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
