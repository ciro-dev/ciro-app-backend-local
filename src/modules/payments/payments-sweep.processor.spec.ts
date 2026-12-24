import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { DEFAULT_PAYMENTS_CONFIG } from './payments.config';
import { PaymentsSweepProcessor } from './payments-sweep.processor';
import { PaymentsSweepService } from './payments-sweep.service';

describe('PaymentsSweepProcessor', () => {
  let sweeper: { sweep: jest.Mock };
  let queue: { upsertJobScheduler: jest.Mock };
  let processor: PaymentsSweepProcessor;

  beforeEach(() => {
    sweeper = { sweep: jest.fn().mockResolvedValue(undefined) };
    queue = { upsertJobScheduler: jest.fn().mockResolvedValue(undefined) };
    processor = new PaymentsSweepProcessor(
      sweeper as unknown as PaymentsSweepService,
      queue as unknown as Queue,
      { ...DEFAULT_PAYMENTS_CONFIG, sweepIntervalMs: 120_000 },
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('keeps one schedule for the whole cluster, at the set interval', async () => {
    await processor.onModuleInit();

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'payments-sweep',
      { every: 120_000 },
      {
        name: 'sweep',
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    );
  });

  it('logs, and does not stop the server, when the schedule cannot be saved', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    queue.upsertJobScheduler.mockRejectedValue(new Error('Redis is down'));

    await expect(processor.onModuleInit()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      'Could not register the payment recovery job: Redis is down',
    );
  });

  it('runs a sweep for a sweep job', async () => {
    await processor.process({ name: 'sweep' } as Job);

    expect(sweeper.sweep).toHaveBeenCalledTimes(1);
  });

  it('ignores another job', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await processor.process({ name: 'other' } as Job);

    expect(sweeper.sweep).not.toHaveBeenCalled();
  });
});
