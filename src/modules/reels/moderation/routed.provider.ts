import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AiServiceChecks } from '../../ai-services/ai-service-checks.service';
import { AiServiceRouter } from '../../ai-services/ai-service-router.service';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import type {
  ModerationProvider,
  ModerationVerdict,
} from './moderation-provider';
import { SightengineModerationProvider } from './sightengine.provider';
import { StubModerationProvider } from './stub.provider';

/**
 * Chooses the moderation provider for each reel through {@link AiServiceRouter},
 * so a super admin can change it without a restart (Task 12).
 */
@Injectable()
export class RoutedModerationProvider
  implements ModerationProvider, OnModuleInit
{
  private readonly logger = new Logger(RoutedModerationProvider.name);

  constructor(
    private readonly router: AiServiceRouter,
    private readonly checks: AiServiceChecks,
    private readonly alerts: OpsAlertService,
    private readonly sightengine: SightengineModerationProvider,
    private readonly stub: StubModerationProvider,
  ) {}

  onModuleInit(): void {
    this.checks.register(['reels_moderation'], async (option) => {
      if (this.provider(option) === this.sightengine) {
        await this.sightengine.check();
      }
    });
  }

  async analyze(
    videoPath: string,
    description: string,
    creatorId = '',
  ): Promise<ModerationVerdict> {
    const { option, fallback } = await this.router.resolve(
      'reels_moderation',
      creatorId,
    );
    try {
      return await this.provider(option).analyze(videoPath, description);
    } catch (error) {
      // Without a fallback the reel stays pending and is retried (FR-066).
      if (!fallback) throw error;
      const reason = (error as Error).message;
      this.logger.warn(`${option} failed, using ${fallback}: ${reason}`);
      void this.alerts.alert(
        'AI_SERVICE_FAILED',
        `reels_moderation failed on ${option}: ${reason}`,
        { service: 'reels_moderation', option, fallback },
      );
      return this.provider(fallback).analyze(videoPath, description);
    }
  }

  private provider(option: string): ModerationProvider {
    if (option === 'sightengine') return this.sightengine;
    if (option === 'stub') return this.stub;
    throw new Error(`Unknown moderation provider ${option}`);
  }
}
