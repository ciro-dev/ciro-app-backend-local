import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { removeExpiredStatusFiles } from './status-media';

const INTERVAL_MS = 30 * 60 * 1000;

/**
 * Deletes the files of expired statuses, every half hour. A plain timer and
 * not a queue job: the files are on the disk of this server.
 */
@Injectable()
export class StatusFilesCleanupService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(StatusFilesCleanupService.name);
  private timer?: NodeJS.Timeout;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.run(), INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async run(): Promise<void> {
    try {
      const removed = await removeExpiredStatusFiles();
      if (removed > 0) this.logger.log(`Deleted ${removed} old status files`);
    } catch (error) {
      this.logger.error(
        `Could not delete old status files: ${(error as Error).message}`,
      );
    }
  }
}
