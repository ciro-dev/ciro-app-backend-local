import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { TRANSLATION_SERVICE } from '../../subscriptions/subscription-services';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import {
  TranslationUsageRepository,
  type AbandonedSession,
  type StartSessionInput,
} from '../repositories/translation-usage.repository';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import { TranslationStateService } from './translation-state.service';

/** How often a running session saves what it used, in case the server stops. */
const SAVE_EVERY_SECONDS = 15;
/** Much longer than a running session goes without saving. */
const ABANDONED_AFTER_MS = 2 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export interface CreditUse {
  /** What the session got so far: less than it asked for once nothing is left. */
  usedSeconds: number;
  /** What the user has left for all their sessions. */
  remainingSeconds: number;
}

/**
 * The seconds one session uses. They count against the user's other sessions
 * at once, and leave the balance as one entry when the session ends.
 */
export class CreditSession {
  private readonly logger = new Logger(CreditSession.name);
  private usedSeconds = 0;
  private savedSeconds = 0;
  private interimDelta = 0;
  private finalDelta = 0;
  private readonly sourceLanguages = new Set<string>();
  /** One step at a time, so nothing is taken after the session is settled. */
  private queue: Promise<unknown> = Promise.resolve();
  private isClosed = false;

  constructor(
    readonly id: string,
    private readonly userId: string,
    private targetLanguage: string,
    /** Asked when the session ends. */
    private readonly usedFallback: () => boolean,
    private readonly credits: TranslationCreditsService,
    private readonly usage: TranslationUsageRepository,
  ) {}

  changeTargetLanguage(language: string): void {
    this.targetLanguage = language;
  }

  /** Counts a caption for the usage record (FR-018). */
  recordCaption(type: 'interim' | 'final', sourceLanguage: string): void {
    if (type === 'interim') this.interimDelta += 1;
    else this.finalDelta += 1;
    this.sourceLanguages.add(sourceLanguage);
  }

  /** `totalSeconds` is what the session used since it started. */
  use(totalSeconds: number): Promise<CreditUse> {
    return this.enqueue(async () => {
      if (this.isClosed) {
        return { usedSeconds: this.usedSeconds, remainingSeconds: 0 };
      }
      const { taken, remaining } = await this.credits.take(
        this.userId,
        this.id,
        Math.max(0, totalSeconds - this.usedSeconds),
      );
      this.usedSeconds += taken;
      if (this.usedSeconds - this.savedSeconds >= SAVE_EVERY_SECONDS) {
        await this.save(this.usedSeconds);
      }
      return { usedSeconds: this.usedSeconds, remainingSeconds: remaining };
    });
  }

  /**
   * Takes what was used from the balance. `isFree` takes nothing, for a
   * session that gave the user nothing. Never throws: what fails here is
   * done by the next sweep.
   */
  close(endReason: TranslationUsageEndReason, isFree = false): Promise<void> {
    return this.enqueue(async () => {
      if (this.isClosed) return;
      this.isClosed = true;
      const seconds = isFree ? 0 : this.usedSeconds;
      try {
        await this.save(seconds);
        await this.credits.settle(this.userId, this.id, seconds);
        await this.usage.finalizeSession(this.id, {
          endReason,
          usedFallback: this.usedFallback(),
        });
      } catch (error) {
        this.logger.error(
          `Session ${this.id} ended with ${seconds}s not settled yet: ${(error as Error).message}`,
        );
      }
    });
  }

  private async save(seconds: number): Promise<void> {
    const { interimDelta, finalDelta } = this;
    await this.usage.flushConsumption(this.id, {
      secondsConsumed: seconds,
      targetLanguage: this.targetLanguage,
      interimDelta,
      finalDelta,
      detectedSourceLanguages: [...this.sourceLanguages],
    });
    this.savedSeconds = seconds;
    this.interimDelta -= interimDelta;
    this.finalDelta -= finalDelta;
  }

  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const result = this.queue.then(step);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

/**
 * The live translation balance of each user, shared by all their sessions
 * (Task 9). It is the balance in the database less what running sessions
 * used, so minutes bought or granted during a call count at once.
 */
@Injectable()
export class TranslationCreditsService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(TranslationCreditsService.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly state: TranslationStateService,
    private readonly subscriptions: SubscriptionsService,
    private readonly usage: TranslationUsageRepository,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(
      () => void this.settleAbandoned(),
      SWEEP_INTERVAL_MS,
    );
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
  }

  /** What the user has left, for a new session or to show. */
  async remainingSeconds(userId: string): Promise<number> {
    const balance = await this.balanceOf(userId);
    const used = await this.state.getUsedSeconds(userId);
    return Math.max(0, balance - used);
  }

  /** `usedFallback` is asked when the session ends. */
  async open(
    input: StartSessionInput,
    usedFallback: () => boolean,
  ): Promise<CreditSession> {
    const { _id } = await this.usage.startSession(input);
    return new CreditSession(
      _id.toString(),
      input.listenerId,
      input.targetLanguage,
      usedFallback,
      this,
      this.usage,
    );
  }

  /** For `CreditSession`: counts seconds as used. */
  async take(
    userId: string,
    sessionId: string,
    seconds: number,
  ): Promise<{ taken: number; remaining: number }> {
    // The balance first. See `settle`.
    const balance = await this.balanceOf(userId);
    return this.state.takeSeconds(userId, sessionId, seconds, balance);
  }

  /** Moves the seconds of an ended session from the live count to the balance. */
  async settle(
    userId: string,
    sessionId: string,
    seconds: number,
  ): Promise<void> {
    // In this order, so no other session sees them counted twice: that could
    // end it while the user still has minutes.
    await this.state.releaseSeconds(userId, sessionId);
    if (seconds <= 0) return;
    await this.subscriptions.consume({
      userId,
      service: TRANSLATION_SERVICE,
      units: seconds,
      idempotencyKey: `translation-usage:${sessionId}`,
    });
  }

  /** Settles the sessions that a server left open when it stopped. */
  async settleAbandoned(): Promise<void> {
    try {
      const abandoned = await this.usage.findAbandoned(
        new Date(Date.now() - ABANDONED_AFTER_MS),
      );
      for (const session of abandoned) await this.settleOne(session);
    } catch (error) {
      this.logger.error(
        `Could not look for abandoned sessions: ${(error as Error).message}`,
      );
    }
  }

  /** One that fails must not hold up the others. The next sweep tries again. */
  private async settleOne({
    _id,
    listenerId,
    secondsConsumed,
  }: AbandonedSession): Promise<void> {
    const sessionId = _id.toString();
    try {
      await this.settle(listenerId.toString(), sessionId, secondsConsumed);
      await this.usage.finalizeSession(sessionId, {
        endReason: TranslationUsageEndReason.PIPELINE_TORN_DOWN,
      });
      this.logger.log(
        `Settled the abandoned session ${sessionId}: ${secondsConsumed}s`,
      );
    } catch (error) {
      this.logger.error(
        `Could not settle the abandoned session ${sessionId}: ${(error as Error).message}`,
      );
    }
  }

  private async balanceOf(userId: string): Promise<number> {
    const { balanceUnits } = await this.subscriptions.getBalance(
      userId,
      TRANSLATION_SERVICE,
    );
    return balanceUnits;
  }
}
