import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import {
  PAYMENTS_CONFIG,
  PAYMENTS_QUEUE,
  PAYMENTS_SWEEP_JOB,
  PAYMENTS_SWEEP_SCHEDULER,
} from './payments.config';
import type { PaymentsConfig } from './payments.config';
import { PaymentsSweepService } from './payments-sweep.service';

@Processor(PAYMENTS_QUEUE)
export class PaymentsSweepProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(PaymentsSweepProcessor.name);

  constructor(
    private readonly sweeper: PaymentsSweepService,
    @InjectQueue(PAYMENTS_QUEUE) private readonly queue: Queue,
    @Inject(PAYMENTS_CONFIG) private readonly config: PaymentsConfig,
  ) {
    super();
  }

  /**
   * Registers the recovery job as a job scheduler: Redis keeps one schedule
   * for the whole cluster, so one instance runs each sweep.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        PAYMENTS_SWEEP_SCHEDULER,
        { every: this.config.sweepIntervalMs },
        {
          name: PAYMENTS_SWEEP_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 100 },
        },
      );
    } catch (error) {
      this.logger.error(
        `Could not register the payment recovery job: ${(error as Error).message}`,
      );
    }
  }

  async process(job: Job): Promise<void> {
    if (job.name === PAYMENTS_SWEEP_JOB) {
      await this.sweeper.sweep();
      return;
    }
    this.logger.warn(`Ignoring unknown job ${job.name}`);
  }
}
