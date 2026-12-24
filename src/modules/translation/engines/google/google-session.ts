import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import type { TranslationService } from '../../services/translation.service';
import { speechCode, voiceFor } from '../languages';
import type { ModelOption } from '../model-options';
import type {
  EngineCallbacks,
  EngineOptions,
  EngineSession,
} from '../translation-engine';
import { speechParts, type GoogleVoiceService } from './google-voice.service';
import type {
  Recognition,
  Recognizer,
  RecognizerCallbacks,
} from './recognizer';

/** One target language. It shares the session's one Speech-to-Text stream. */
interface Branch {
  /** `false` until the next segment, for a target added mid-segment (FR-016). */
  active: boolean;
  /** Number of the segment being spoken. */
  segment: number;
  /** Final translations and their voice go out one after the other. */
  finals: Promise<void>;
  voice: Promise<void>;
}

type GoogleOption = Extract<ModelOption, { engine: 'google' }>;

/** Speech-to-Text, then Google Translate, then Text-to-Speech for finals. */
export class GoogleSession implements EngineSession {
  private readonly logger = new Logger(GoogleSession.name);
  private readonly id = randomUUID();
  private readonly branches = new Map<string, Branch>();
  private readonly recognizer: Recognizer;
  private inSegment = false;
  private closed = false;

  constructor(
    private readonly model: GoogleOption,
    private readonly options: EngineOptions,
    private readonly on: EngineCallbacks,
    private readonly translation: TranslationService,
    private readonly voice: GoogleVoiceService,
    createRecognizer: (on: RecognizerCallbacks) => Recognizer,
  ) {
    this.recognizer = createRecognizer({
      onRecognition: (result) => this.handleRecognition(result),
      onError: (reason) => this.on.onError(reason),
    });
  }

  addTarget(language: string): Promise<void> {
    if (!this.branches.has(language)) {
      // Throws before the first sentence when there is no voice for it.
      if (this.options.wantAudio) voiceFor(language, this.model.voice);
      this.branches.set(language, {
        active: !this.inSegment,
        segment: 0,
        finals: Promise.resolve(),
        voice: Promise.resolve(),
      });
    }
    return Promise.resolve();
  }

  removeTarget(language: string): Promise<void> {
    if (this.branches.delete(language)) {
      this.translation.clearPending(this.key(language));
    }
    return Promise.resolve();
  }

  sendAudio(pcm16k: Buffer): void {
    this.recognizer.write(pcm16k);
  }

  async endInput(): Promise<void> {
    await this.recognizer.end();
    for (const branch of this.branches.values()) {
      await branch.finals;
      await branch.voice;
    }
  }

  close(): Promise<void> {
    this.closed = true;
    this.recognizer.close();
    for (const language of [...this.branches.keys()]) {
      void this.removeTarget(language);
    }
    return Promise.resolve();
  }

  /** Throttle key of {@link TranslationService}. */
  private key(language: string): string {
    return `${this.id}:${language}`;
  }

  private handleRecognition(result: Recognition): void {
    if (this.closed) return;
    const sourceLanguage = this.options.sourceLanguage ?? result.sourceLanguage;
    this.inSegment = !result.isFinal;
    this.on.onSourceText(result.text, result.isFinal, sourceLanguage);

    for (const [language, branch] of this.branches) {
      if (!branch.active) {
        branch.active = result.isFinal;
      } else if (result.isFinal) {
        this.translateFinal(language, branch, result.text, sourceLanguage);
      } else {
        this.translateInterim(language, branch, result.text, sourceLanguage);
      }
    }
  }

  private translateInterim(
    language: string,
    branch: Branch,
    text: string,
    sourceLanguage: string,
  ): void {
    const { segment } = branch;
    this.translation.scheduleInterimTranslation(
      this.key(language),
      text,
      language,
      sourceLanguage,
      (translated) => {
        // After the finals before it, and never after its own final.
        void branch.finals.then(() => {
          if (segment !== branch.segment || !this.isOpen(language, branch)) {
            return;
          }
          this.on.onTranslatedText(language, translated.text, false);
        });
      },
      this.model.translation,
    );
  }

  private translateFinal(
    language: string,
    branch: Branch,
    text: string,
    sourceLanguage: string,
  ): void {
    branch.segment += 1;
    const translation = this.twice(() =>
      this.translation.translateFinal(
        this.key(language),
        text,
        language,
        sourceLanguage,
        this.model.translation,
      ),
    );
    branch.finals = branch.finals.then(async () => {
      try {
        const translated = await translation;
        if (!this.isOpen(language, branch)) return;
        this.on.onTranslatedText(language, translated.text, true);
        if (this.options.wantAudio) {
          this.speak(language, branch, translated.text);
        }
      } catch (error) {
        this.fail('Translation', language, error);
      }
    });
  }

  private speak(language: string, branch: Branch, text: string): void {
    for (const part of speechParts(text)) {
      const audio = this.twice(() =>
        this.voice.synthesize(part, language, this.model.voice),
      );
      branch.voice = branch.voice.then(async () => {
        try {
          const pcm24k = await audio;
          if (this.isOpen(language, branch)) this.on.onAudio(language, pcm24k);
        } catch (error) {
          this.fail('Text-to-Speech', language, error);
        }
      });
    }
  }

  /** A sentence that can't be translated must not disappear unnoticed. */
  private fail(step: string, language: string, error: unknown): void {
    if (this.closed) return;
    this.logger.warn(
      `${step} failed for ${language}: ${(error as Error).message}`,
    );
    this.on.onError('service_outage');
  }

  /** Runs a request now, and once more if it fails. */
  private twice<T>(request: () => Promise<T>): Promise<T> {
    const result = request().catch(() => {
      if (this.closed) throw new Error('Session closed');
      return request();
    });
    // It is awaited after the sentences before it, which may take longer.
    result.catch(() => undefined);
    return result;
  }

  private isOpen(language: string, branch: Branch): boolean {
    return !this.closed && this.branches.get(language) === branch;
  }
}

/** Speech-to-Text code of the language the user chose, if any. */
export function chosenSpeechCode(options: EngineOptions): string | undefined {
  return options.sourceLanguage
    ? speechCode(options.sourceLanguage)
    : undefined;
}
