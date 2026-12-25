import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken } from '@nestjs/mongoose';
import { AppController } from './app.controller';
import { AppService } from './app.service';

describe('AppController', () => {
  let appController: AppController;
  const command = jest.fn();
  const ping = jest.fn();

  beforeEach(async () => {
    command.mockReset().mockResolvedValue({ ok: 1 });
    ping.mockReset().mockResolvedValue('PONG');
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        { provide: getConnectionToken(), useValue: { db: { command } } },
        { provide: 'REDIS_CLIENT', useValue: { ping } },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });
  });

  describe('version', () => {
    const originalEnv = { ...process.env };
    beforeEach(() => {
      for (const platform of ['IOS', 'ANDROID']) {
        delete process.env[`MIN_APP_BUILD_${platform}`];
        delete process.env[`REELS_${platform}_STORE_URL`];
      }
    });
    afterAll(() => {
      process.env = originalEnv;
    });

    it.each(['ios', 'android'] as const)(
      'makes nobody on %s update without settings',
      (platform) => {
        const none = { minimumBuild: 0, storeUrl: null };
        expect(appController.version(platform as never)).toEqual(none);
        process.env.MIN_APP_BUILD_IOS = '';
        process.env.MIN_APP_BUILD_ANDROID = '';
        expect(appController.version(platform as never)).toEqual(none);
      },
    );

    it('answers for each platform', () => {
      process.env.MIN_APP_BUILD_IOS = '220';
      process.env.REELS_IOS_STORE_URL = 'https://apps.apple.com/app/id1';
      process.env.MIN_APP_BUILD_ANDROID = '219';
      process.env.REELS_ANDROID_STORE_URL = 'https://play.google.com/x';
      expect(appController.version('ios' as never)).toEqual({
        minimumBuild: 220,
        storeUrl: 'https://apps.apple.com/app/id1',
      });
      expect(appController.version('android' as never)).toEqual({
        minimumBuild: 219,
        storeUrl: 'https://play.google.com/x',
      });
    });
  });

  describe('health', () => {
    it('is ok while both databases answer', async () => {
      expect(await appController.health()).toMatchObject({ status: 'ok' });
    });

    it('names the database that fails', async () => {
      ping.mockRejectedValue(new Error('closed'));
      const failure = await appController.health().catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ServiceUnavailableException);
      expect((failure as ServiceUnavailableException).getResponse()).toEqual(
        expect.objectContaining({ data: { mongodb: true, redis: false } }),
      );
    });

    it('does not wait for a database that never answers', async () => {
      jest.useFakeTimers();
      try {
        command.mockReturnValue(new Promise(() => undefined));
        const failure = appController.health().catch((e: unknown) => e);
        await jest.advanceTimersByTimeAsync(3000);
        expect(
          ((await failure) as ServiceUnavailableException).getResponse(),
        ).toEqual(
          expect.objectContaining({ data: { mongodb: false, redis: true } }),
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
