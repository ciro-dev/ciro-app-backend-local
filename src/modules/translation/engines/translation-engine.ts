import type { ModelOption } from './model-options';

/**
 * One interface for every translation model (Task 2). An engine gets audio and
 * returns text and audio. It knows nothing about LiveKit, sockets or billing,
 * so calls and talk and translate use the same ones.
 */
export interface TranslationEngine {
  readonly name: 'google' | 'gemini';
  open(options: EngineOptions, on: EngineCallbacks): Promise<EngineSession>;
}

export interface EngineOptions {
  /** The chosen option, including its voice. */
  model: ModelOption;
  /** Set in talk and translate. Empty in calls, where the engine detects it. */
  sourceLanguage?: string;
  /** `false` = captions only. */
  wantAudio: boolean;
}

export interface EngineSession {
  /** Throws {@link UnsupportedLanguageError} when the model lacks the language. */
  addTarget(language: string): Promise<void>;
  removeTarget(language: string): Promise<void>;
  /** 16-bit mono PCM at 16 kHz. */
  sendAudio(pcm16k: Buffer): void;
  /** Resolves when all output has arrived, or when the session is closed. */
  endInput(): Promise<void>;
  /** No callback fires afterwards. */
  close(): Promise<void>;
}

export interface EngineCallbacks {
  /**
   * Text of the speech. Until `isFinal`, the next text replaces this one.
   * `language` is the language that was heard, when the engine knows it.
   */
  onSourceText(text: string, isFinal: boolean, language?: string): void;
  /** Per target, every text of a sentence arrives before the next sentence. */
  onTranslatedText(target: string, text: string, isFinal: boolean): void;
  /** 16-bit mono PCM at 24 kHz. */
  onAudio(target: string, pcm24k: Buffer): void;
  /** The session is over. Its owner closes it. */
  onError(reason: EngineErrorReason): void;
}

/** Mirrors the `translation_unavailable.reason` enum (contracts/socket-events.md, FR-014/SC-010). */
export type EngineErrorReason =
  | 'language_undetected'
  | 'unsupported_language'
  | 'service_outage';

export class UnsupportedLanguageError extends Error {
  constructor(readonly language: string) {
    super(`Language ${language} is not supported by this model`);
  }
}
