import type { EngineErrorReason } from '../translation-engine';

export interface Recognition {
  text: string;
  isFinal: boolean;
  /** Locked source language for this segment (FR-013a). */
  sourceLanguage: string;
}

export interface RecognizerCallbacks {
  onRecognition(result: Recognition): void;
  onError(reason: EngineErrorReason): void;
}

/** Speech-to-Text for one speaker, for as long as the session lasts. */
export interface Recognizer {
  write(pcm16k: Buffer): void;
  /** Resolves when the last result has arrived, or when closed. */
  end(): Promise<void>;
  close(): void;
}

export interface RecognizerConfig {
  /** Language to listen for until one is detected. */
  primaryLanguage: string;
  /** Other languages to detect. */
  candidateLanguages: string[];
  /** How long before Google's ~5-min streaming limit to change streams. */
  sttRotationLeadMs: number;
  sttRotationOverlapMs: number;
}

/** How long the last results may take after the audio ends. */
export const LAST_RESULTS_TIMEOUT_MS = 5_000;
