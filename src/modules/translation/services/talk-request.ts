import { Logger } from '@nestjs/common';
import type { AiServiceChoice } from '../../ai-services/ai-service-router.service';
import type { ModelSession } from '../engines/model-session';
import type { EngineCallbacks } from '../engines/translation-engine';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import { SpeechTrimmer } from './speech-trimmer';
import type { CreditSession } from './translation-credits.service';

/** 16-bit mono PCM at 16 kHz. */
const BYTES_PER_SECOND = 32_000;
/** The app sends audio for as long as the button is held. */
const NO_AUDIO_TIMEOUT_MS = 30_000;

/** Why a request ended early (contract, `voiceTranslate:error`). */
export type TalkErrorReason =
  | 'insufficient_credits'
  | 'unsupported_language'
  | 'service_outage'
  | 'busy';

/** What the server sends, without the `voiceTranslate:` prefix and `requestId`. */
export interface TalkEvents {
  ready: { remainingSeconds: number; model?: string };
  text: { kind: 'source' | 'translation'; text: string; isFinal: boolean };
  audio: { seq: number; pcm: Buffer };
  done: { remainingSeconds: number };
  error: { reason: TalkErrorReason };
}

export type TalkEmitter = <E extends keyof TalkEvents>(
  event: E,
  payload: TalkEvents[E],
) => void;

/** What a request needs from the server around it. */
export interface TalkDependencies {
  /** Minimum balance (seconds) to start. */
  minimumSeconds: number;
  balance(): Promise<number>;
  choose(): Promise<AiServiceChoice>;
  /** Starts taking from the balance, which the user's calls may use too. */
  openCredits(
    choice: AiServiceChoice,
    usedFallback: () => boolean,
  ): Promise<Pick<CreditSession, 'use' | 'close'>>;
  createSession(choice: AiServiceChoice, on: EngineCallbacks): ModelSession;
}

/**
 * One press of the talk button (Task 8). The session starts with the press,
 * not when it ends, so the translation is ready sooner. Audio that arrives
 * before the session does is held. Nothing of the conversation is stored.
 */
export class TalkRequest {
  private readonly logger = new Logger(TalkRequest.name);
  private readonly trimmer = new SpeechTrimmer();
  private session?: ModelSession;
  /** Audio that arrived before there was a session. */
  private readonly early: Buffer[] = [];
  private credits?: Pick<CreditSession, 'use' | 'close'>;
  /** What this request may use in all. Changes when the balance does. */
  private balanceSeconds = 0;
  private receivedBytes = 0;
  private reportedSeconds = 0;
  /** The user got at least a part of the translation. */
  private hasAnswered = false;
  private lastSeq = -1;
  private nextSeq = 0;
  private started?: Promise<void>;
  private inputEnded = false;
  private isOver = false;
  private noAudioTimer?: NodeJS.Timeout;

  constructor(
    readonly requestId: string,
    private readonly targetLanguage: string,
    private readonly dependencies: TalkDependencies,
    private readonly emit: TalkEmitter,
    /** Called once, when the request no longer counts as active. */
    private readonly onOver: () => void,
  ) {}

  start(): Promise<void> {
    this.waitForAudio();
    this.started = this.open().catch((error: unknown) => {
      this.logger.warn(
        `Talk and translate did not start: ${(error as Error).message}`,
      );
      return this.fail('service_outage');
    });
    return this.started;
  }

  audio(seq: number, pcm16k: Buffer): void {
    if (this.isOver || this.inputEnded || seq <= this.lastSeq) return;
    this.lastSeq = seq;
    this.waitForAudio();
    // The balance isn't known yet. It is applied when it is.
    if (!this.session) this.early.push(pcm16k);
    else this.accept(this.session, pcm16k);
  }

  /** The button was released: finish what was said. */
  async stop(): Promise<void> {
    if (this.inputEnded || this.isOver) return;
    this.inputEnded = true;
    clearTimeout(this.noAudioTimer);
    await this.finish();
  }

  /** Ends the request without sending anything. Speech so far is charged. */
  async cancel(): Promise<void> {
    if (!this.end()) return;
    await this.session?.close();
    await this.settle(TranslationUsageEndReason.CANCELLED);
  }

  private async open(): Promise<void> {
    const balance = await this.dependencies.balance();
    if (this.isOver) return;
    this.balanceSeconds = balance;
    if (balance < this.dependencies.minimumSeconds) {
      await this.fail('insufficient_credits');
      return;
    }

    const choice = await this.dependencies.choose();
    if (this.isOver) return;
    this.credits = await this.dependencies.openCredits(
      choice,
      () => (this.session?.currentOption ?? choice.option) !== choice.option,
    );
    if (this.isOver) {
      await this.settle(TranslationUsageEndReason.CANCELLED);
      return;
    }
    const session = this.dependencies.createSession(choice, {
      onSourceText: (text, isFinal) =>
        this.send('text', { kind: 'source', text, isFinal }),
      onTranslatedText: (_target, text, isFinal) => {
        this.hasAnswered = true;
        this.send('text', { kind: 'translation', text, isFinal });
      },
      onAudio: (_target, pcm24k) => {
        const pcm = this.trimmer.push(pcm24k);
        if (!pcm) return;
        this.hasAnswered = true;
        this.send('audio', { seq: this.nextSeq++, pcm });
      },
      onError: () => void this.fail('service_outage'),
    });
    this.session = session;
    for (const pcm of this.early.splice(0)) this.accept(session, pcm);

    await session.start([this.targetLanguage]);
    this.send('ready', {
      remainingSeconds: this.remainingSeconds,
      ...(choice.isTestUser ? { model: session.currentOption } : {}),
    });
  }

  /** Passes audio on until the balance is used up. */
  private accept(session: ModelSession, pcm16k: Buffer): void {
    const left = this.balanceSeconds * BYTES_PER_SECOND - this.receivedBytes;
    const pcm = pcm16k.subarray(0, Math.max(0, left));
    this.receivedBytes += pcm.length;
    if (pcm.length > 0) session.sendAudio(pcm);

    if (this.usedSeconds > this.reportedSeconds) void this.report();
    if (pcm16k.length >= left && !this.inputEnded) {
      this.inputEnded = true;
      clearTimeout(this.noAudioTimer);
      void this.finish();
    }
  }

  /** Waits for the last words, then reports the end. */
  private async finish(): Promise<void> {
    try {
      await this.started;
      if (this.isOver) return;
      await this.session?.endInput();
      await this.report();
    } catch (error) {
      this.logger.warn(
        `Talk and translate did not finish: ${(error as Error).message}`,
      );
      await this.fail('service_outage');
      return;
    }
    if (this.isOver) return;
    const { remainingSeconds } = this;
    const hasRunOut =
      this.receivedBytes >= this.balanceSeconds * BYTES_PER_SECOND;
    if (hasRunOut) this.send('error', { reason: 'insufficient_credits' });
    else this.send('done', { remainingSeconds });
    this.end();
    await this.session?.close();
    await this.settle(
      hasRunOut
        ? TranslationUsageEndReason.CREDITS_EXHAUSTED
        : TranslationUsageEndReason.COMPLETED,
    );
  }

  /** Free when it broke before the user got any translation. */
  private async fail(reason: TalkErrorReason): Promise<void> {
    if (this.isOver) return;
    // Now, because words that come later are not sent.
    const isFree = !this.hasAnswered;
    this.send('error', { reason });
    this.end();
    await this.session?.close();
    await this.settle(TranslationUsageEndReason.SERVICE_ERROR, isFree);
  }

  private send<E extends keyof TalkEvents>(
    event: E,
    payload: TalkEvents[E],
  ): void {
    if (!this.isOver) this.emit(event, payload);
  }

  /** Returns `false` when the request was over already. */
  private end(): boolean {
    if (this.isOver) return false;
    this.isOver = true;
    clearTimeout(this.noAudioTimer);
    this.onOver();
    return true;
  }

  /** A started second counts as a whole one. */
  private get usedSeconds(): number {
    return Math.ceil(this.receivedBytes / BYTES_PER_SECOND);
  }

  private get remainingSeconds(): number {
    return Math.max(0, this.balanceSeconds - this.usedSeconds);
  }

  /** Counts the seconds received so far against the user's balance. */
  private async report(): Promise<void> {
    if (!this.credits) return;
    this.reportedSeconds = this.usedSeconds;
    try {
      const use = await this.credits.use(this.usedSeconds);
      // Changes when a call uses the same balance, or the user buys minutes.
      this.balanceSeconds = use.usedSeconds + use.remainingSeconds;
    } catch (error) {
      this.logger.error(
        `Could not count ${this.usedSeconds}s of talk and translate: ${(error as Error).message}`,
      );
    }
  }

  private async settle(
    reason: TranslationUsageEndReason,
    isFree = false,
  ): Promise<void> {
    if (!isFree) await this.report();
    await this.credits?.close(reason, isFree);
  }

  private waitForAudio(): void {
    clearTimeout(this.noAudioTimer);
    this.noAudioTimer = setTimeout(() => {
      this.logger.warn('No audio and no stop from the app: request ended');
      void this.fail('service_outage');
    }, NO_AUDIO_TIMEOUT_MS);
  }
}
