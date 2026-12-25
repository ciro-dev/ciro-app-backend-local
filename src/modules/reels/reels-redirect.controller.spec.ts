import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  ReelsRedirectController,
  renderRedirectPage,
} from './reels-redirect.controller';

describe('renderRedirectPage (FR-039a)', () => {
  it('redirects iPhone user agents to the App Store', () => {
    const { url, html } = renderRedirectPage(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    );
    expect(url).toContain('apps.apple.com');
    expect(html).toContain('http-equiv="refresh"');
  });

  it('redirects Android user agents to Google Play', () => {
    const { url } = renderRedirectPage('Mozilla/5.0 (Linux; Android 14)');
    expect(url).toContain('play.google.com');
  });

  it('shows a dual-link page (no auto-redirect) for desktop/unknown user agents', () => {
    const { url, html } = renderRedirectPage(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    );
    expect(url).toBeNull();
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain('App Store');
    expect(html).toContain('Google Play');
  });
});

describe('GET /reels/:id', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ReelsRedirectController],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  it('does not print the id from the URL, so a link cannot add content', async () => {
    const id = encodeURIComponent('<a href="https://evil.example">Win</a>');

    const { text } = await request(app.getHttpServer())
      .get(`/reels/${id}`)
      .expect(200);

    expect(text).toContain('Watch this reel');
    expect(text).not.toContain('evil.example');
  });
});
