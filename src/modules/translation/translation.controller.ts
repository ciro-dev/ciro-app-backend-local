import { Controller, Get, Inject, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TRANSLATION_SERVICE } from '../subscriptions/subscription-services';
import {
  SubscriptionsService,
  legacySubscriptionFields,
} from '../subscriptions/subscriptions.service';
import { TranslationUsageRepository } from './repositories/translation-usage.repository';
import { TranslationCreditsService } from './services/translation-credits.service';
import { TRANSLATION_CONFIG } from './translation.config';
import type { TranslationConfig } from './translation.config';

interface BalanceResponse {
  remainingSeconds: number;
  remainingMinutes: number;
  tier: string;
  status: string;
  lowBalanceThresholdSeconds: number;
}

interface ActiveSessionResponse {
  roomId?: string;
  speakerId?: string;
  targetLanguage: string;
  startedAt: Date;
  secondsConsumed: number;
}

/**
 * Read-only client-UX endpoints backing translation gating/restoration
 * (contracts/rest-endpoints.md). Subscription lifecycle stays on
 * {@link TranslationGateway} — nothing here opens a pipeline or stream.
 */
@UseGuards(JwtAuthGuard)
@Controller('translation')
export class TranslationController {
  constructor(
    private readonly subscriptions: SubscriptionsService,
    private readonly credits: TranslationCreditsService,
    private readonly translationUsageRepository: TranslationUsageRepository,
    @Inject(TRANSLATION_CONFIG) private readonly config: TranslationConfig,
  ) {}

  /**
   * GET /translation/balance — remaining credits for client gating/UX (FR-021).
   * Less what running sessions used, which leaves the balance when they end.
   */
  @Get('balance')
  async getBalance(
    @Request() req: { user: { userId: string } },
  ): Promise<BalanceResponse> {
    const { userId } = req.user;
    const [balance, remainingSeconds] = await Promise.all([
      this.subscriptions.getBalance(userId, TRANSLATION_SERVICE),
      this.credits.remainingSeconds(userId),
    ]);

    return {
      remainingSeconds,
      remainingMinutes: Math.floor(remainingSeconds / 60),
      ...legacySubscriptionFields(balance),
      lowBalanceThresholdSeconds: this.config.lowBalanceSeconds,
    };
  }

  /** GET /translation/sessions/active — caller's active sessions for UI restoration after reconnect. */
  @Get('sessions/active')
  async getActiveSessions(
    @Request() req: { user: { userId: string } },
  ): Promise<ActiveSessionResponse[]> {
    const sessions = await this.translationUsageRepository.findActiveSessions(
      req.user.userId,
    );

    return sessions.map((session) => ({
      roomId: session.roomId,
      speakerId: session.speakerId,
      targetLanguage: session.targetLanguage,
      startedAt: session.startedAt,
      secondsConsumed: session.secondsConsumed,
    }));
  }
}
