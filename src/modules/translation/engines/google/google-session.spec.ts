import type { TranslationService } from '../../services/translation.service';
import { MODEL_OPTIONS } from '../model-options';
import { UnsupportedLanguageError } from '../translation-engine';
import { GoogleSession } from './google-session';
import type { GoogleVoiceService } from './google-voice.service';
import type { RecognizerCallbacks } from './recognizer';

const flush = () => new Promise((resolve) => setImmediate(resolve));

type Interim = (result: { text: string; targetLanguage: string }) => void;

describe('GoogleSession', () => {
  let events: string[];
  let recognizer: {
    write: jest.Mock;
    end: jest.Mock;
    close: jest.Mock;
  };
  let hear: RecognizerCallbacks;
  let translation: {
    translateFinal: jest.Mock;
    scheduleInterimTranslation: jest.Mock;
    clearPending: jest.Mock;
  };
  let synthesize: jest.Mock;

  function open(
    options: { wantAudio?: boolean; sourceLanguage?: string } = {},
    model = MODEL_OPTIONS['google-standard'],
  ): GoogleSession {
    if (model.engine !== 'google') throw new Error('Not a google option');
    return new GoogleSession(
      model,
      { model, wantAudio: true, ...options },
      {
        onSourceText: (text, isFinal, language) =>
          events.push(`source ${text} ${isFinal} ${language}`),
        onTranslatedText: (target, text, isFinal) =>
          events.push(`${target} ${text} ${isFinal}`),
        onAudio: (target, pcm) => events.push(`${target} audio ${String(pcm)}`),
        onError: (reason) => events.push(`error ${reason}`),
      },
      translation as unknown as TranslationService,
      { synthesize } as unknown as GoogleVoiceService,
      (callbacks) => {
        hear = callbacks;
        return recognizer;
      },
    );
  }

  const say = (text: string, isFinal: boolean) =>
    hear.onRecognition({ text, isFinal, sourceLanguage: 'en-US' });

  beforeEach(() => {
    events = [];
    recognizer = {
      write: jest.fn(),
      end: jest.fn().mockResolvedValue(undefined),
      close: jest.fn(),
    };
    translation = {
      translateFinal: jest.fn((_key, text: string, targetLanguage: string) =>
        Promise.resolve({ text: `<${text}>`, targetLanguage }),
      ),
      scheduleInterimTranslation: jest.fn(),
      clearPending: jest.fn(),
    };
    synthesize = jest.fn((text: string) => Promise.resolve(Buffer.from(text)));
  });

  it('voices final sentences only, in the order they were said', async () => {
    const release: (() => void)[] = [];
    synthesize.mockImplementation(
      (text: string) =>
        new Promise((resolve) =>
          release.push(() => resolve(Buffer.from(text))),
        ),
    );
    const session = open();
    await session.addTarget('ar');
    say('Hel', false);
    say('Hello', true);
    say('Bye', true);
    await flush();
    expect(synthesize).toHaveBeenCalledTimes(2);

    // The second sentence is ready first.
    release[1]();
    await flush();
    expect(events.filter((e) => e.includes('audio'))).toEqual([]);
    release[0]();
    await flush();
    expect(events.filter((e) => e.startsWith('ar'))).toEqual([
      'ar <Hello> true',
      'ar <Bye> true',
      'ar audio <Hello>',
      'ar audio <Bye>',
    ]);
  });

  it('makes no voice for captions', async () => {
    const session = open({ wantAudio: false });
    await session.addTarget('ar');
    say('Hello', true);
    await flush();
    expect(events).toContain('ar <Hello> true');
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('keeps interim text of the next sentence behind the final before it', async () => {
    let finish: () => void = () => undefined;
    translation.translateFinal.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ text: 'final 1', targetLanguage: 'ar' });
        }),
    );
    const session = open({ wantAudio: false });
    await session.addTarget('ar');

    say('one', false);
    const [first] = translation.scheduleInterimTranslation.mock.calls as [
      unknown,
      unknown,
      unknown,
      unknown,
      Interim,
    ][];
    say('one two', true);
    say('next', false);
    const [, second] = translation.scheduleInterimTranslation.mock.calls as [
      unknown,
      unknown,
      unknown,
      unknown,
      Interim,
    ][];

    // Too late: its sentence is final already.
    first[4]({ text: 'late', targetLanguage: 'ar' });
    second[4]({ text: 'interim 2', targetLanguage: 'ar' });
    await flush();
    finish();
    await flush();
    expect(events.filter((e) => e.startsWith('ar'))).toEqual([
      'ar final 1 true',
      'ar interim 2 false',
    ]);
  });

  it('tries a sentence again once, then reports the outage', async () => {
    const session = open({ wantAudio: false });
    await session.addTarget('ar');
    translation.translateFinal.mockRejectedValueOnce(new Error('busy'));
    say('Hello', true);
    await flush();
    expect(events).toContain('ar <Hello> true');

    translation.translateFinal.mockRejectedValue(new Error('no permission'));
    say('Again', true);
    await flush();
    expect(events).toContain('error service_outage');
  });

  it('reports the outage when the voice fails', async () => {
    const session = open();
    await session.addTarget('ar');
    synthesize.mockRejectedValue(new Error('disabled'));
    say('Hello', true);
    await flush();
    await flush();
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(events).toContain('error service_outage');
  });

  it('uses the models of the option', async () => {
    const session = open({}, MODEL_OPTIONS['google-plus']);
    await session.addTarget('ar');
    say('Hello', true);
    await flush();
    expect(translation.translateFinal).toHaveBeenCalledWith(
      expect.any(String),
      'Hello',
      'ar',
      'en-US',
      'translation-llm',
    );
    expect(synthesize).toHaveBeenCalledWith('<Hello>', 'ar', 'chirp3-hd');
  });

  it('refuses a language without a voice only when there must be one', () => {
    expect(() => open().addTarget('nl')).toThrow(UnsupportedLanguageError);
    expect(() => open({ wantAudio: false }).addTarget('nl')).not.toThrow();
  });

  it('resolves endInput after the last voice', async () => {
    let finish: () => void = () => undefined;
    synthesize.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(Buffer.from('voice'));
        }),
    );
    const session = open({ sourceLanguage: 'en' });
    await session.addTarget('ar');
    recognizer.end.mockImplementation(() => {
      say('last words', true);
      return Promise.resolve();
    });
    const ended = jest.fn();
    const end = session.endInput().then(ended);
    await flush();
    expect(ended).not.toHaveBeenCalled();
    finish();
    await end;
    expect(events[events.length - 1]).toBe('ar audio voice');
  });

  it('sends nothing after close, or for a removed target', async () => {
    const session = open();
    await session.addTarget('ar');
    await session.addTarget('fr');
    say('Hello', true);
    await session.removeTarget('fr');
    await flush();
    expect(events.some((e) => e.startsWith('ar <'))).toBe(true);
    expect(events.some((e) => e.startsWith('fr'))).toBe(false);

    events = [];
    say('Bye', true);
    await session.close();
    await flush();
    expect(events).toEqual(['source Bye true en-US']);
    expect(recognizer.close).toHaveBeenCalled();
  });
});
