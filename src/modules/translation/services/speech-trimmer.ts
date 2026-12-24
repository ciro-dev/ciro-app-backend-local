import { AUDIBLE_LOUDNESS, loudness } from '../engines/pcm';

/** 20 ms of 16-bit mono PCM at 24 kHz. */
const FRAME_BYTES = 960;
/** Quiet frames kept before the first word, so its onset isn't cut. */
const LEAD_IN_FRAMES = 3;

/**
 * Drops the silence before the first word and after the last one. Pauses in
 * between are kept: they are held back until the next word proves them to be.
 */
export class SpeechTrimmer {
  private hasStarted = false;
  private quiet: Buffer[] = [];

  /** Returns the audio that can go out now, if any. */
  push(pcm24k: Buffer): Buffer | undefined {
    let first = -1;
    let end = 0;
    for (let at = 0; at < pcm24k.length; at += FRAME_BYTES) {
      const frame = pcm24k.subarray(at, at + FRAME_BYTES);
      if (loudness(frame) <= AUDIBLE_LOUDNESS) continue;
      if (first < 0) first = at;
      end = at + frame.length;
    }

    if (first < 0) {
      // Before the first word, only its lead-in is worth keeping.
      this.quiet = this.hasStarted
        ? [...this.quiet, pcm24k]
        : [pcm24k.subarray(-LEAD_IN_FRAMES * FRAME_BYTES)];
      return undefined;
    }

    let speech = pcm24k.subarray(0, end);
    if (!this.hasStarted) {
      this.hasStarted = true;
      const start = first - LEAD_IN_FRAMES * FRAME_BYTES;
      if (start >= 0) {
        this.quiet = [];
        speech = pcm24k.subarray(start, end);
      }
    }
    const out = Buffer.concat([...this.quiet, speech]);
    this.quiet = end < pcm24k.length ? [pcm24k.subarray(end)] : [];
    return out;
  }
}
