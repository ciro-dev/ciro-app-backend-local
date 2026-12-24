import type { SilenceGate } from './silence-gate';

/** A cough is not a sentence: this much speech needs a language. 16 kHz PCM. */
const MIN_SPEECH_BYTES = 2 * 32_000;
/** How long Speech-to-Text may take to name a language after the first pause. */
const DETECTION_TIMEOUT_MS = 10_000;

/**
 * Notices speech in a language that Speech-to-Text can't recognize.
 *
 * The clock starts at the first pause after real speech. While it detects the
 * language, Speech-to-Text can stay silent until a sentence ends, however long
 * the sentence is.
 */
export class LanguageWatch {
  private speechBytes = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly onUndetected: () => void) {}

  /** Call for every chunk, after `gate` got it. */
  listen(pcm16k: Buffer, gate: SilenceGate): void {
    if (this.stopped || this.timer) return;
    if (gate.speaking) this.speechBytes += pcm16k.length;
    if (!gate.closed || this.speechBytes < MIN_SPEECH_BYTES) return;
    this.timer = setTimeout(this.onUndetected, DETECTION_TIMEOUT_MS);
  }

  /** The language is known, or no longer of interest. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
