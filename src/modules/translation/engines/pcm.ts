/** Loudness (RMS) of 16-bit little-endian PCM, on a 0–32767 scale. */
export function loudness(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readInt16LE(i * 2);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Loudness above which a model's voice counts as audible. Gemini sends audio
 * without a break, and its pauses are close to digital silence.
 */
export const AUDIBLE_LOUDNESS = 200;

/** True when any 20 ms of `pcm24k` is audible. A long quiet part can't hide a word. */
export function isAudible(pcm24k: Buffer): boolean {
  for (let at = 0; at < pcm24k.length; at += 960) {
    if (loudness(pcm24k.subarray(at, at + 960)) > AUDIBLE_LOUDNESS) return true;
  }
  return false;
}

/** Cuts a stream of PCM into chunks of one size. */
export class PcmChunker {
  private rest: Buffer = Buffer.alloc(0);

  constructor(private readonly chunkBytes: number) {}

  push(pcm: Buffer): Buffer[] {
    let data = this.rest.length > 0 ? Buffer.concat([this.rest, pcm]) : pcm;
    const chunks: Buffer[] = [];
    while (data.length >= this.chunkBytes) {
      chunks.push(data.subarray(0, this.chunkBytes));
      data = data.subarray(this.chunkBytes);
    }
    this.rest = Buffer.from(data);
    return chunks;
  }

  /** What is left, filled up with silence. `undefined` when nothing is. */
  flush(): Buffer | undefined {
    if (this.rest.length === 0) return undefined;
    const chunk = Buffer.alloc(this.chunkBytes);
    this.rest.copy(chunk);
    this.rest = Buffer.alloc(0);
    return chunk;
  }
}

/** Turns 24 kHz PCM into 16 kHz. Good enough for the samples of the checks. */
export function to16k(pcm24k: Buffer): Buffer {
  const samples = Math.floor(pcm24k.length / 6) * 2;
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 2) {
    const at = i * 3;
    const [a, b, c] = [0, 2, 4].map((offset) =>
      pcm24k.readInt16LE(at + offset),
    );
    out.writeInt16LE(a, i * 2);
    out.writeInt16LE(Math.round((b + c) / 2), i * 2 + 2);
  }
  return out;
}
