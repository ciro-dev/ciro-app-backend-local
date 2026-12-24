import { loudness } from '../pcm';

/**
 * Minimum RMS on a 0–32767 scale that counts as speech:
 *   ~50–200  = near-silent (zeros, mic off)
 *   ~200–400 = quiet-room / breath noise
 *   ~500+    = speech
 * Raise it if background noise counts as speech. Lower it if the first word is
 * frequently missed.
 */
export const SPEECH_LOUDNESS = 400;
/**
 * Quiet audio still passes for this long before the gate closes. Speech-to-Text
 * ends a sentence only after 0.6 to 0.8 seconds of silence (measured on
 * 2026-12-24). With less, the last sentence would arrive when the speaker
 * talks again, or never.
 */
const SILENCE_WINDOW_MS = 1_500;
/**
 * Audio kept while the gate is closed and passed on when speech resumes, so
 * the onset just before the threshold is not lost.
 */
const PRE_SPEECH_BUFFER_MS = 300;

/** Holds back silence, so Speech-to-Text gets (and bills) speech only. */
export class SilenceGate {
  private silentSince: number | null = null;
  private readonly preBuffer: { pcm: Buffer; at: number }[] = [];

  /** True while the last frame was speech. */
  speaking = false;
  /** True after {@link SILENCE_WINDOW_MS} of silence, until speech resumes. */
  closed = false;

  /** How long it has been silent. */
  get silentForMs(): number {
    return this.silentSince === null ? 0 : Date.now() - this.silentSince;
  }

  /** Returns what may pass now: nothing, this frame, or the kept onset too. */
  push(pcm: Buffer): Buffer[] {
    const now = Date.now();
    if (loudness(pcm) > SPEECH_LOUDNESS) {
      this.speaking = true;
      this.silentSince = null;
      this.closed = false;
      const onset = this.preBuffer.splice(0).map((kept) => kept.pcm);
      return [...onset, pcm];
    }

    this.speaking = false;
    this.silentSince ??= now;
    if (now - this.silentSince >= SILENCE_WINDOW_MS) this.closed = true;
    if (!this.closed) return [pcm];

    this.preBuffer.push({ pcm, at: now });
    while (now - this.preBuffer[0].at > PRE_SPEECH_BUFFER_MS) {
      this.preBuffer.shift();
    }
    return [];
  }
}
