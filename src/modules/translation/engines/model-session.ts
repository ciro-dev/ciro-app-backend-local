import { Logger } from '@nestjs/common';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import type { AiServiceChoice } from '../../ai-services/ai-service-router.service';
import { modelOption } from './model-options';
import { SessionTimings, type TimingMode } from './session-timings';
import {
  UnsupportedLanguageError,
  type EngineCallbacks,
  type EngineErrorReason,
  type EngineOptions,
  type EngineSession,
} from './translation-engine';
import type { TranslationEngines } from './translation-engines';

/** 16-bit mono PCM at 16 kHz. */
const BYTES_PER_SECOND = 32_000;
/** Audio kept for the fallback: at most this much, not yet translated. */
const MAX_REPLAY_BYTES = 30 * BYTES_PER_SECOND;
/** Speech that a translation does not cover yet when it arrives. */
const REPLAY_TAIL_BYTES = BYTES_PER_SECOND;

export interface ModelSessionOptions {
  choice: AiServiceChoice;
  sourceLanguage?: string;
  wantAudio: boolean;
  /** Where the response times in the session's log line start. */
  timing: TimingMode;
}

/**
 * One session on the option chosen for it (Task 5). If that option fails to
 * start or breaks, the session goes on with the fallback, and operations get
 * an alert. A test user has no fallback, so they see the error.
 */
export class ModelSession implements EngineSession {
  private readonly logger = new Logger('TranslationSession');
  private readonly targets = new Set<string>();
  private readonly timings: SessionTimings;
  private option: string;
  private usedFallback = false;
  private error?: string;
  private session?: EngineSession;
  /** Counts the options tried. Only the last one's output is passed on. */
  private attempt = 0;
  /** Set while an option is starting. */
  private starting?: Promise<void>;
  /** Audio that arrived while an option was starting. */
  private readonly waiting: Buffer[] = [];
  /** Audio whose translation has not arrived yet. */
  private readonly replay: Buffer[] = [];
  private replayBytes = 0;
  private closed = false;

  constructor(
    private readonly engines: TranslationEngines,
    private readonly alerts: OpsAlertService,
    private readonly options: ModelSessionOptions,
    private readonly on: EngineCallbacks,
  ) {
    this.option = options.choice.option;
    this.timings = new SessionTimings(options.timing);
  }

  /** The option that runs now, as test users see it. */
  get currentOption(): string {
    return this.option;
  }

  /** Throws when neither the option nor its fallback can start. */
  async start(targets: string[]): Promise<void> {
    for (const target of targets) this.targets.add(target);
    try {
      await this.run(this.open());
    } catch (error) {
      this.error ??= (error as Error).message;
      await this.close();
      throw error;
    }
  }

  async addTarget(language: string): Promise<void> {
    if (this.targets.has(language)) return;
    // First, so that a fallback that starts meanwhile gets it too.
    this.targets.add(language);
    try {
      await this.starting;
      await this.session?.addTarget(language);
    } catch (error) {
      this.targets.delete(language);
      throw error;
    }
  }

  async removeTarget(language: string): Promise<void> {
    this.targets.delete(language);
    await this.session?.removeTarget(language);
  }

  sendAudio(pcm16k: Buffer): void {
    if (this.closed) return;
    this.timings.input(pcm16k);
    if (this.fallback) this.keep(pcm16k);
    if (this.session && !this.starting) this.session.sendAudio(pcm16k);
    else this.waiting.push(pcm16k);
  }

  async endInput(): Promise<void> {
    this.timings.inputEnded();
    // If the option breaks while it finishes, the fallback finishes instead.
    for (;;) {
      while (this.starting) await this.starting.catch(() => undefined);
      const { session } = this;
      if (this.closed || !session) return;
      await session.endInput();
      if (session === this.session && !this.starting) return;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.log();
    await this.session?.close();
  }

  private get fallback(): string | null {
    return this.usedFallback ? null : this.options.choice.fallback;
  }

  private run(starting: Promise<void>): Promise<void> {
    this.starting = starting.finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async open(): Promise<void> {
    try {
      await this.openOption();
    } catch (error) {
      if (error instanceof UnsupportedLanguageError) throw error;
      if (this.closed) throw error;
      this.reportFailure((error as Error).message);
      if (!this.fallback) throw error;
      this.option = this.fallback;
      this.usedFallback = true;
      await this.open();
    }
  }

  private async openOption(): Promise<void> {
    const model = modelOption(this.option);
    const options: EngineOptions = {
      model,
      sourceLanguage: this.options.sourceLanguage,
      wantAudio: this.options.wantAudio,
    };
    const attempt = ++this.attempt;
    let brokenWhileStarting: EngineErrorReason | undefined;
    // The last words of an option that was replaced must not get through.
    const ifCurrent =
      <A extends unknown[]>(callback: (...args: A) => void) =>
      (...args: A) => {
        if (!this.closed && attempt === this.attempt) callback(...args);
      };

    const session = await this.engines.for(model).open(options, {
      onSourceText: ifCurrent((text, isFinal, language) => {
        this.timings.heard(language);
        this.on.onSourceText(text, isFinal, language);
      }),
      onTranslatedText: ifCurrent((target, text, isFinal) => {
        this.timings.text();
        if (isFinal) this.forget(REPLAY_TAIL_BYTES);
        this.on.onTranslatedText(target, text, isFinal);
      }),
      onAudio: ifCurrent((target, pcm24k) => {
        this.timings.audio(pcm24k);
        this.on.onAudio(target, pcm24k);
      }),
      onError: ifCurrent((reason) => {
        if (this.session) this.handleError(reason);
        else brokenWhileStarting = reason;
      }),
    });

    try {
      await Promise.all([...this.targets].map((t) => session.addTarget(t)));
      if (brokenWhileStarting) throw new Error(brokenWhileStarting);
      if (this.closed) throw new Error('Closed while it was starting');
    } catch (error) {
      await session.close();
      throw error;
    }
    this.session = session;
    for (const pcm of this.waiting.splice(0)) session.sendAudio(pcm);
  }

  private handleError(reason: EngineErrorReason): void {
    this.error = reason;
    // A pause or an unknown language would end the fallback too.
    if (reason !== 'service_outage' || !this.fallback) {
      if (reason === 'service_outage') this.reportFailure('it broke');
      this.on.onError(reason);
      return;
    }

    const { fallback, session: broken } = this;
    this.reportFailure('it broke');
    this.option = fallback;
    this.usedFallback = true;
    this.waiting.unshift(...this.replay.splice(0));
    this.session = undefined;
    void broken?.close();
    this.run(this.open()).catch(() => {
      if (!this.closed) this.on.onError('service_outage');
    });
  }

  private reportFailure(reason: string): void {
    const { choice } = this.options;
    this.error = reason;
    // Whoever tests an option sees the error themselves.
    if (choice.isTestUser) return;
    void this.alerts.alert(
      'AI_SERVICE_FAILED',
      `${choice.service} failed on ${this.option}: ${reason}`,
      {
        service: choice.service,
        option: this.option,
        fallback: this.fallback,
      },
    );
  }

  private keep(pcm16k: Buffer): void {
    this.replay.push(pcm16k);
    this.replayBytes += pcm16k.length;
    this.forget(MAX_REPLAY_BYTES);
  }

  private forget(keepBytes: number): void {
    while (this.replay.length > 0 && this.replayBytes > keepBytes) {
      this.replayBytes -= this.replay.shift()?.length ?? 0;
    }
  }

  /**
   * Task 11: one line per session, so the options can be compared from the
   * logs. It never holds what was said.
   */
  private log(): void {
    const { choice, sourceLanguage } = this.options;
    this.logger.log(
      JSON.stringify({
        event: 'translation_session',
        service: choice.service,
        option: this.option,
        usedFallback: this.usedFallback,
        testUser: choice.isTestUser,
        ...this.timings.summary(sourceLanguage),
        targetLanguages: [...this.targets],
        error: this.error ?? null,
      }),
    );
  }
}
