import { SessionTimings } from './session-timings';
import { tone } from './testing/fake-stt';

const SPEECH = tone(100, 5000);
const VOICE = tone(100, 3000, 24);

describe('SessionTimings', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('measures calls from the start of each spoken sentence', () => {
    const timings = new SessionTimings('sentence');
    for (const [textAfter, audioAfter] of [
      [300, 700],
      [500, 900],
      [400, 800],
    ]) {
      jest.advanceTimersByTime(3_000);
      timings.input(SPEECH);
      jest.advanceTimersByTime(textAfter);
      timings.input(SPEECH);
      timings.text();
      timings.text();
      timings.audio(tone(100, 0, 24));
      jest.advanceTimersByTime(audioAfter - textAfter);
      timings.audio(VOICE);
    }
    timings.heard('ar-SA');
    expect(timings.summary()).toEqual({
      sourceLanguages: ['ar-SA'],
      inputSeconds: 0.6,
      timeToFirstTextMs: 400,
      timeToFirstAudioMs: 800,
      sentences: 3,
    });
  });

  it('is negative when text was there before the button was released', () => {
    const timings = new SessionTimings('stop');
    timings.text();
    jest.advanceTimersByTime(1_000);
    timings.inputEnded();
    jest.advanceTimersByTime(200);
    timings.audio(VOICE);
    expect(timings.summary('en')).toMatchObject({
      timeToFirstTextMs: -1_000,
      timeToFirstAudioMs: 200,
    });
  });

  it('has no times for a session without output', () => {
    expect(new SessionTimings('stop').summary('en')).toMatchObject({
      timeToFirstTextMs: null,
      timeToFirstAudioMs: null,
    });
  });
});
