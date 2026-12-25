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
