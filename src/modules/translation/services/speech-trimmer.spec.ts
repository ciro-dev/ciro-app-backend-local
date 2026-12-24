import { tone } from '../engines/testing/fake-stt';
import { SpeechTrimmer } from './speech-trimmer';

const voice = (ms: number) => tone(ms, 3000, 24);
const quiet = (ms: number) => tone(ms, 0, 24);
const ms = (pcm: Buffer | undefined) => (pcm ? pcm.length / 48 : 0);

describe('SpeechTrimmer', () => {
  it('drops the silence before the first word, except its lead-in', () => {
    const trimmer = new SpeechTrimmer();
    expect(trimmer.push(quiet(250))).toBeUndefined();
    expect(trimmer.push(quiet(250))).toBeUndefined();
    const out = trimmer.push(Buffer.concat([quiet(20), voice(230)]));
    expect(ms(out)).toBe(60 + 250);
  });

  it('cuts inside the packet that holds the first word', () => {
    const out = new SpeechTrimmer().push(
      Buffer.concat([quiet(200), voice(40)]),
    );
    expect(ms(out)).toBe(60 + 40);
  });

  it('keeps pauses between words, and drops the silence after the last', () => {
    const trimmer = new SpeechTrimmer();
    expect(ms(trimmer.push(Buffer.concat([voice(100), quiet(100)])))).toBe(100);
    expect(trimmer.push(quiet(250))).toBeUndefined();
    const next = trimmer.push(voice(100));
    expect(next).toEqual(Buffer.concat([quiet(350), voice(100)]));
    expect(trimmer.push(quiet(5_000))).toBeUndefined();
  });
});
