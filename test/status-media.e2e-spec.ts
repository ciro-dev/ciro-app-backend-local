import { ThrottlerModule } from '@nestjs/throttler';
import { readFileSync, rmSync } from 'fs';
import { basename, join } from 'path';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { STATUS_UPLOAD_DIR } from '../src/modules/status/status-media';
import { StatusModule } from '../src/modules/status/status.module';
import { bootTestApp, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

/** A real 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('Status media (e2e)', () => {
  let t: TestApp;
  let author: TestUser;
  let stranger: TestUser;
  let statusId: string;
  let mediaUrl: string;

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        StatusModule,
      ],
    });
    author = await createUser(t.app, 'Author');
    stranger = await createUser(t.app, 'Stranger');
    const res = await request(t.app.getHttpServer())
      .post('/status/upload')
      .set(author.auth)
      .field('clientStatusId', `e2e-${Date.now()}`)
      .field('contentType', 'image')
      .field('privacy', 'public')
      .attach('file', PNG, { filename: 'me.png', contentType: 'image/png' })
      .expect(201);
    const { data } = res.body as { data: { id: string; mediaUrl: string } };
    statusId = data.id;
    mediaUrl = data.mediaUrl;
  }, 120_000);

  afterAll(async () => {
    if (mediaUrl) {
      rmSync(join(STATUS_UPLOAD_DIR, basename(mediaUrl)), { force: true });
    }
    await t?.close();
  });

  const get = (path: string, user?: TestUser) => {
    const req = request(t.app.getHttpServer()).get(path);
    return user ? req.set(user.auth) : req;
  };

  it('gives the author their picture', async () => {
    const res = await get(mediaUrl, author).expect(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect((res.body as Buffer).equals(PNG)).toBe(true);
  });

  it('gives a stranger 404, and nobody anything without a login', async () => {
    await get(mediaUrl, stranger).expect(404);
    await get(mediaUrl).expect(401);
  });

  // Release review item S7: these returned the named file from the server.
  it.each([
    '..%2F..%2Fpackage.json',
    '..%2F..%2F..%2F..%2F..%2F..%2F..%2F..%2Fetc%2Fhosts',
    'other.png',
  ])('never reads a file named in the address: %s', async (name) => {
    const res = await get(`/status/media/${statusId}/${name}`, author).expect(
      200,
    );
    expect((res.body as Buffer).equals(PNG)).toBe(true);
    expect(res.body).not.toEqual(readFileSync('package.json'));
  });
});
