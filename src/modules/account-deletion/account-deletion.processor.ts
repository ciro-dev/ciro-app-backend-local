import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { AccountCleanupService } from './account-cleanup.service';
import {
  ACCOUNT_CLEANUP_JOB,
  ACCOUNT_CLEANUP_SWEEP_INTERVAL_MS,
  ACCOUNT_CLEANUP_SWEEP_JOB,
  ACCOUNT_CLEANUP_SWEEP_SCHEDULER,
  ACCOUNT_DELETION_QUEUE,
} from './account-deletion.constants';

type CleanupJob = Job<{ userId: string }>;

@Processor(ACCOUNT_DELETION_QUEUE)
export class AccountDeletionProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(AccountDeletionProcessor.name);

  constructor(
    private readonly cleanup: AccountCleanupService,
    @InjectQueue(ACCOUNT_DELETION_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  /** One schedule in Redis for the whole cluster, so one instance runs each. */
  async onModuleInit(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        ACCOUNT_CLEANUP_SWEEP_SCHEDULER,
        { every: ACCOUNT_CLEANUP_SWEEP_INTERVAL_MS },
        {
          name: ACCOUNT_CLEANUP_SWEEP_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 100 },
        },
      );
    } catch (error) {
      this.logger.error(
        `Could not register the account cleanup sweep: ${(error as Error).message}`,
      );
    }
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case ACCOUNT_CLEANUP_JOB:
        await this.cleanup.cleanUp((job as CleanupJob).data.userId);
        return;
      case ACCOUNT_CLEANUP_SWEEP_JOB:
        await this.cleanup.sweep();
        return;
      default:
        this.logger.warn(`Ignoring unknown job ${job.name}`);
    }
  }

  /** The next sweep tries again. */
  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? 'unknown'} failed: ${error.message}`);
  }
}
