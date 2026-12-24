import {
  fakeSpeechClient,
  tone,
  type FakeSttStream,
} from '../testing/fake-stt';
import { ContinuousRecognizer } from './continuous-recognizer';

const config = {
  primaryLanguage: 'en-US',
  candidateLanguages: ['ar-SA', 'fr-FR'],
  sttRotationLeadMs: 280_000,
  sttRotationOverlapMs: 1_500,
};
const SPEECH = tone(100, 5000);
const SILENCE = tone(100, 0);

describe('ContinuousRecognizer', () => {
  let streams: FakeSttStream[];
  let recognizer: ContinuousRecognizer;
  let heard: string[];
  let onError: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    heard = [];
    onError = jest.fn();
  });
  afterEach(() => {
    recognizer.close();
    jest.useRealTimers();
  });

  function open(language?: string): void {
    const speech = fakeSpeechClient();
    streams = speech.streams;
    recognizer = new ContinuousRecognizer(speech.client, config, language, {
      onRecognition: ({ text, isFinal, sourceLanguage }) =>
        heard.push(`${text}${isFinal ? '.' : '…'} ${sourceLanguage}`),
      onError,
    });
  }

  /** Sends 100 ms chunks at the speed of speech. */
  function say(pcm: Buffer, chunks = 1): void {
    for (let i = 0; i < chunks; i++) {
      recognizer.write(pcm);
      jest.advanceTimersByTime(100);
    }
  }

  it('listens for the chosen language only, and keeps quiet audio', () => {
    open('ar-EG');
    say(SILENCE, 20);

    expect(streams[0].config.languageCode).toBe('ar-EG');
    expect(streams[0].config.alternativeLanguageCodes).toBeUndefined();
    expect(streams[0].audio).toHaveLength(20);

    // Google writes the code in lower case. The chosen one is reported.
    streams[0].hear('مرحبا', true, 'ar-eg');
    expect(heard).toEqual(['مرحبا. ar-EG']);
  });

  it('holds back silence in calls, and keeps the onset of the next word', () => {
    open();
    say(SPEECH);
    say(SILENCE, 30);
    const before = streams[0].audio.length;
    // Speech-to-Text ends a sentence only after 0.8 seconds of silence.
    expect(before).toBeGreaterThan(10);
    expect(before).toBeLessThan(18);

    say(SPEECH);
    // 300 ms of the silence before the word goes in with it.
    expect(streams[0].audio.length - before).toBeGreaterThanOrEqual(3);
  });

  it('changes streams in a pause and loses nothing', () => {
    open('en-US');
    jest.advanceTimersByTime(280_000);
    say(SPEECH, 5);
    // The limit is near, but someone is speaking.
    expect(streams).toHaveLength(1);

    streams[0].hear('first', false);
    say(SILENCE, 8);
    expect(streams).toHaveLength(2);
    expect(streams[0].end).toHaveBeenCalled();
    expect(streams[0].cancel).not.toHaveBeenCalled();

    // The new stream is faster. Its text waits for the old one's.
    streams[1].hear('second', true);
    expect(heard).toEqual(['first… en-US']);
    streams[0].hear('first sentence', true);
    streams[0].emit('end');
    expect(heard).toEqual([
      'first… en-US',
      'first sentence. en-US',
      'second. en-US',
    ]);
  });

  it('changes streams without a pause before Google closes the old one', () => {
    open('en-US');
    jest.advanceTimersByTime(280_000);
    say(SPEECH, 149);
    expect(streams).toHaveLength(1);
    say(SPEECH, 3);
    expect(streams).toHaveLength(2);
  });

  it('makes the last interim text final when Google does not', () => {
    open('en-US');
    say(SPEECH);
    streams[0].hear('unfinished', false);
    void recognizer.end();
    jest.advanceTimersByTime(5_000);
    expect(heard).toEqual(['unfinished… en-US', 'unfinished. en-US']);
  });

  it('goes on after a pause that made Google end the stream', () => {
    open();
    say(SPEECH);
    streams[0].hear('before', true, 'fr-FR');
    say(SILENCE, 100);
    streams[0].emit(
      'error',
      Object.assign(new Error('Audio Timeout Error'), { code: 11 }),
    );
    say(SILENCE, 10);
    expect(streams).toHaveLength(1);

    say(SPEECH);
    expect(streams).toHaveLength(2);
    // It listens for the language it heard before.
    expect(streams[1].config.languageCode).toBe('fr-FR');
    streams[1].hear('after', true, 'fr-FR');
    expect(heard).toEqual(['before. fr-FR', 'after. fr-FR']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits for the end of a long sentence before it gives up on the language', () => {
    open();
    say(SPEECH, 250);
    expect(onError).not.toHaveBeenCalled();
    say(SILENCE, 30);
    streams[0].hear('long sentence', true, 'ar-SA');
    say(SPEECH, 30);
    say(SILENCE, 200);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports an unknown language 10 seconds after the first pause', () => {
    open();
    say(SPEECH, 30);
    say(SILENCE, 100);
    expect(onError).not.toHaveBeenCalled();
    say(SPEECH, 30);
    expect(onError).toHaveBeenCalledWith('language_undetected');
  });

  it('reports nothing for silence and short noises', () => {
    open();
    say(SILENCE, 50);
    say(SPEECH, 5);
    say(SILENCE, 200);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a broken service', () => {
    open('en-US');
    streams[0].emit('error', new Error('boom'));
    expect(onError).toHaveBeenCalledWith('service_outage');
  });

  it('resolves end() after the last result, and at once when closed', async () => {
    open('en-US');
    say(SPEECH);
    const ended = jest.fn();
    const end = recognizer.end().then(ended);
    await Promise.resolve();
    expect(ended).not.toHaveBeenCalled();
    streams[0].hear('done', true);
    streams[0].emit('end');
    await end;
    expect(heard).toEqual(['done. en-US']);

    open('en-US');
    const closing = recognizer.end();
    recognizer.close();
    await closing;
    expect(streams[0].cancel).toHaveBeenCalled();
  });
});
