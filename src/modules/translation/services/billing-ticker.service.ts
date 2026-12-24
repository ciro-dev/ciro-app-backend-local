import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from '@nestjs/common';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import { TRANSLATION_CONFIG } from '../translation.config';
import type { TranslationConfig } from '../translation.config';
import type { StartSessionInput } from '../repositories/translation-usage.repository';
import {
  TranslationCreditsService,
  type CreditSession,
} from './translation-credits.service';

export interface BillingSessionParams extends StartSessionInput {
  roomId: string;
  speakerId: string;
  /** Asked when the session ends. */
  usedFallback: () => boolean;
}

export interface BillingTickerCallbacks {
  /**
   * Fired when the remaining seconds reach the low-balance threshold (FR-024a,
   * SC-015). Fired again only after the user got more minutes.
   */
  onCreditsLow: (remainingSeconds: number) => void;
  /** Fired once the live balance reaches 0; the manager closes this listener's branch (FR-023, FR-024). */
  onExhausted: () => void;
}

interface BillingSession {
  service: string;
  option: string;
  mode: string;
  credits: CreditSession;
  seconds: number;
  isLow: boolean;
  ticker: NodeJS.Timeout;
  callbacks: BillingTickerCallbacks;
}

/**
 * Charges a listener one second of balance per second, for each speaker they
 * have translated (FR-022, Task 9). The rate is the same for every model, for
 * text and voice, and when the fallback runs.
 */
@Injectable()
export class BillingTickerService implements OnModuleDestroy {
  private readonly logger = new Logger(BillingTickerService.name);
  private readonly sessions = new Map<string, BillingSession>();
  /** The last `start` of each key, so two of them can't both open a session. */
  private readonly starts = new Map<string, Promise<void>>();

  constructor(
    private readonly credits: TranslationCreditsService,
    @Inject(TRANSLATION_CONFIG) private readonly config: TranslationConfig,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.all(
      [...this.sessions.keys()].map((key) =>
        this.end(key, TranslationUsageEndReason.PIPELINE_TORN_DOWN),
      ),
    );
  }

  private key(roomId: string, speakerId: string, listenerId: string): string {
    return `${roomId}:${speakerId}:${listenerId}`;
  }

  /** Records a dispatched caption for the session's usage counters (FR-018). */
  recordCaption(
    roomId: string,
    speakerId: string,
    listenerId: string,
    type: 'interim' | 'final',
    sourceLanguage: string,
  ): void {
    this.sessions
      .get(this.key(roomId, speakerId, listenerId))
      ?.credits.recordCaption(type, sourceLanguage);
  }

  /**
   * Starts billing for a subscribed listener. With a session running, only its
   * language changes, unless the listener is on another model or mode now: that
   * ends it and starts the next one, so each record is about one model.
   */
  async start(
    params: BillingSessionParams,
    callbacks: BillingTickerCallbacks,
  ): Promise<void> {
    const key = this.key(params.roomId, params.speakerId, params.listenerId);
    const start = (this.starts.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.open(key, params, callbacks));
    this.starts.set(key, start);
    try {
      await start;
    } finally {
      if (this.starts.get(key) === start) this.starts.delete(key);
    }
  }

  private async open(
    key: string,
    params: BillingSessionParams,
    callbacks: BillingTickerCallbacks,
  ): Promise<void> {
    const running = this.sessions.get(key);
    if (
      running?.service === params.service &&
      running.option === params.option &&
      running.mode === params.mode
    ) {
      running.credits.changeTargetLanguage(params.targetLanguage);
      return;
    }
    await this.end(key, TranslationUsageEndReason.MODE_CHANGED);

    const { usedFallback, ...input } = params;
    const credits = await this.credits.open(input, usedFallback);
    this.sessions.set(key, {
      service: params.service,
      option: params.option,
      mode: params.mode,
      credits,
      seconds: 0,
      isLow: false,
      ticker: setInterval(() => void this.tick(key), 1000),
      callbacks,
    });
  }

  private async tick(key: string): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    session.seconds += 1;

    let remaining: number;
    try {
      const use = await session.credits.use(session.seconds);
      remaining = use.remainingSeconds;
    } catch (error) {
      // The next tick asks for this second too.
      this.logger.error(
        `Could not charge session ${session.credits.id}: ${(error as Error).message}`,
      );
      return;
    }
    if (this.sessions.get(key) !== session) return;

    const isLow = remaining <= this.config.lowBalanceSeconds;
    if (isLow && !session.isLow) session.callbacks.onCreditsLow(remaining);
    session.isLow = isLow;

    // FR-023, SC-012.
    if (remaining === 0) {
      this.logger.log(
        `Translation credits exhausted (session ${session.credits.id})`,
      );
      await this.end(key, TranslationUsageEndReason.CREDITS_EXHAUSTED);
      session.callbacks.onExhausted();
    }
  }

  /** Stops billing for a listener leaving voluntarily (unsubscribe, disconnect, pipeline teardown). */
  async stop(
    roomId: string,
    speakerId: string,
    listenerId: string,
    endReason: TranslationUsageEndReason,
  ): Promise<void> {
    await this.end(this.key(roomId, speakerId, listenerId), endReason);
  }

  private async end(
    key: string,
    endReason: TranslationUsageEndReason,
  ): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    clearInterval(session.ticker);
    this.sessions.delete(key);
    await session.credits.close(endReason);
  }
}
