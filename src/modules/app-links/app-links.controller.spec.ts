import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { GlobalExceptionFilter } from '../../common/filters/global-exception.filter';
import { GlobalResponseInterceptor } from '../../common/interceptors/global-response.interceptor';
import { AppLinksModule } from './app-links.module';
import { profileLinkFor } from './app-links.util';

const ENV_KEYS = [
  'APP_LINK_BASE_URL',
  'IOS_APP_ID',
  'ANDROID_PACKAGE_NAME',
  'ANDROID_CERT_SHA256',
  'REELS_IOS_STORE_URL',
  'REELS_ANDROID_STORE_URL',
];

describe('App links', () => {
  const originalEnv = { ...process.env };
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppLinksModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalInterceptors(new GlobalResponseInterceptor());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterAll(async () => {
    process.env = originalEnv;
    await app.close();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path);

  describe('profileLinkFor', () => {
    it('uses cirochat.com by default', () => {
      expect(profileLinkFor('user1', 'ahmed_m')).toMatch(
        /^https:\/\/cirochat\.com\/u\/ahmed_m\/[0-9a-f]{10}$/,
      );
    });

    it('uses APP_LINK_BASE_URL without its trailing slash', () => {
      process.env.APP_LINK_BASE_URL = 'https://staging.example.com/';
      expect(profileLinkFor('user1', 'ahmed_m')).toMatch(
        /^https:\/\/staging\.example\.com\/u\/ahmed_m\//,
      );
    });

    it('differs for another user with the same ciroId', () => {
      expect(profileLinkFor('user1', 'ahmed_m')).not.toBe(
        profileLinkFor('user2', 'ahmed_m'),
      );
    });
  });

  describe('GET /u/:ciroId/:code', () => {
    const CODE = '3f9a2b7c1d';

    it('serves the path that profileLinkFor builds', async () => {
      const { pathname } = new URL(profileLinkFor('user1', 'ahmed_m'));
      const res = await get(pathname).expect(200);
      expect(res.text).toContain(`href="cirochat://${pathname}"`);
    });

    it('returns an HTML page that opens the lowercase ciroId in the app', async () => {
      const res = await get(`/u/Ahmed_M/${CODE}`).expect(200);

      expect(res.headers['content-type']).toContain('text/html');
      expect(res.text).toContain(`href="cirochat:///u/ahmed_m/${CODE}"`);
      expect(res.text).not.toContain('Ahmed_M');
    });

    it.each([
      `ab/${CODE}`,
      `${'a'.repeat(31)}/${CODE}`,
      `ahmed-m/${CODE}`,
      `%3Cb%3Eahmed%3C%2Fb%3E/${CODE}`,
      'ahmed_m',
      'ahmed_m/abc',
      'ahmed_m/%3Cb%3Ehi%3C%2Fb%3E',
    ])('returns 404 for the malformed link /u/%s', async (path) => {
      await get(`/u/${path}`).expect(404);
    });

    it('shows only the store links that are configured', async () => {
      process.env.REELS_IOS_STORE_URL = 'https://apps.apple.com/app/id1';

      const { text } = await get(`/u/ahmed_m/${CODE}`).expect(200);

      expect(text).toContain('href="https://apps.apple.com/app/id1"');
      expect(text).not.toContain('Google Play');
    });
  });

  it('serves the Apple file as plain JSON for /u/ links only', async () => {
    const res = await get('/.well-known/apple-app-site-association').expect(
      200,
    );

    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({
      applinks: {
        details: [
          {
            appIDs: ['TY73VN2JFG.com.cirochat.zooz.chinaparts'],
            components: [{ '/': '/u/*' }],
          },
        ],
      },
    });
  });

  describe('GET /.well-known/assetlinks.json', () => {
    it('is an empty list without a fingerprint', async () => {
      const res = await get('/.well-known/assetlinks.json').expect(200);
      expect(res.body).toEqual([]);
    });

    it('lists every fingerprint as plain JSON', async () => {
      process.env.ANDROID_PACKAGE_NAME = 'com.cirochat.app';
      process.env.ANDROID_CERT_SHA256 = 'AA:BB, CC:DD,';

      const res = await get('/.well-known/assetlinks.json').expect(200);

      expect(res.headers['content-type']).toContain('application/json');
      expect(res.body).toEqual([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.cirochat.app',
            sha256_cert_fingerprints: ['AA:BB', 'CC:DD'],
          },
        },
      ]);
    });
  });
});
