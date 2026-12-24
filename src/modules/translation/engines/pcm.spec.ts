import { isAudible, loudness, PcmChunker, to16k } from './pcm';
import { tone } from './testing/fake-stt';

describe('pcm', () => {
  it('measures loudness', () => {
    expect(loudness(tone(20, 1000))).toBe(1000);
    expect(loudness(Buffer.alloc(0))).toBe(0);
  });

  it('hears a short word in a long quiet part', () => {
    const quiet = tone(1000, 0, 24);
    expect(isAudible(quiet)).toBe(false);
    expect(isAudible(Buffer.concat([quiet, tone(20, 3000, 24), quiet]))).toBe(
      true,
    );
  });

  it('cuts a stream into equal chunks and keeps the rest', () => {
    const chunker = new PcmChunker(4);
    expect(chunker.push(Buffer.from([1, 2, 3]))).toEqual([]);
    expect(chunker.push(Buffer.from([4, 5, 6, 7, 8, 9]))).toEqual([
      Buffer.from([1, 2, 3, 4]),
      Buffer.from([5, 6, 7, 8]),
    ]);
    expect(chunker.flush()).toEqual(Buffer.from([9, 0, 0, 0]));
    expect(chunker.flush()).toBeUndefined();
  });

  it('turns 24 kHz into 16 kHz', () => {
    const out = to16k(tone(300, 700, 24));
    expect(out).toHaveLength(300 * 32);
    expect(loudness(out)).toBe(700);
  });
});
