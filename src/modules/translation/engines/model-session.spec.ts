import { Logger } from '@nestjs/common';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import type { AiServiceChoice } from '../../ai-services/ai-service-router.service';
import { ModelSession } from './model-session';
import { FakeEngine } from './testing/fake-engine';
import { tone } from './testing/fake-stt';
import { UnsupportedLanguageError } from './translation-engine';
import type { TranslationEngines } from './translation-engines';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('ModelSession', () => {
  let engine: FakeEngine;
  let alert: jest.Mock;
  let events: string[];
  let log: jest.SpyInstance;

  function create(choice: Partial<AiServiceChoice> = {}): ModelSession {
    return new ModelSession(
      { for: () => engine } as unknown as TranslationEngines,
      { alert } as unknown as OpsAlertService,
      {
        choice: {
          service: 'talk_translate',
          option: 'gemini-live',
          fallback: 'google-standard',
          isTestUser: false,
          ...choice,
        },
        sourceLanguage: 'ar',
        wantAudio: true,
        timing: 'stop',
      },
      {
        onSourceText: (text) => events.push(`source ${text}`),
        onTranslatedText: (target, text) => events.push(`${target} ${text}`),
        onAudio: (target) => events.push(`${target} audio`),
        onError: (reason) => events.push(`error ${reason}`),
      },
    );
  }

  const logged = () =>
    JSON.parse(log.mock.calls.at(-1)?.[0] as string) as Record<string, unknown>;

  beforeEach(() => {
    engine = new FakeEngine();
    alert = jest.fn().mockResolvedValue(undefined);
    events = [];
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('runs the chosen option and holds audio until it is open', async () => {
    const session = create();
    session.sendAudio(Buffer.from([1, 1]));
    const starting = session.start(['en']);
    session.sendAudio(Buffer.from([2, 2]));
    await starting;
    session.sendAudio(Buffer.from([3, 3]));

    expect(engine.last.options).toMatchObject({
      model: { name: 'gemini-live' },
      sourceLanguage: 'ar',
      wantAudio: true,
    });
    expect([...engine.last.targets]).toEqual(['en']);
    expect(engine.last.audio.map((pcm) => pcm[0])).toEqual([1, 2, 3]);
    expect(alert).not.toHaveBeenCalled();
  });

  it('uses the fallback when the option does not start, and alerts', async () => {
    engine.broken.add('gemini-live');
    const session = create();
    await session.start(['en']);
    expect(session.currentOption).toBe('google-standard');
    expect(alert).toHaveBeenCalledWith(
      'AI_SERVICE_FAILED',
      expect.stringContaining('gemini-live is down'),
      {
        service: 'talk_translate',
        option: 'gemini-live',
        fallback: 'google-standard',
      },
    );
    await session.close();
    expect(logged()).toMatchObject({
      option: 'google-standard',
      usedFallback: true,
    });
  });

  it('gives a test user the real error, without an alert', async () => {
    engine.broken.add('gemini-live');
    const session = create({ fallback: null, isTestUser: true });
    await expect(session.start(['en'])).rejects.toThrow('gemini-live is down');
    expect(alert).not.toHaveBeenCalled();
    expect(logged()).toMatchObject({
      testUser: true,
      error: 'gemini-live is down',
    });
  });

  it('fails when the fallback does not start either', async () => {
    engine.broken.add('gemini-live').add('google-standard');
    await expect(create().start(['en'])).rejects.toThrow(
      'google-standard is down',
    );
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('goes on with the fallback mid-session, from the last translation', async () => {
    const session = create();
    await session.start(['en']);
    const broken = engine.last;
    session.sendAudio(tone(2000, 1));
    broken.on.onTranslatedText('en', 'done.', true);
    session.sendAudio(tone(500, 2));

    broken.on.onError('service_outage');
    session.sendAudio(tone(100, 3));
    await flush();

    expect(broken.closed).toBe(true);
    expect(engine.last).not.toBe(broken);
    expect(engine.last.options.model.name).toBe('google-standard');
    expect([...engine.last.targets]).toEqual(['en']);
    // The untranslated part again, then what came while it was starting.
    expect(engine.last.audio.map((pcm) => pcm[0])).toEqual([2, 3]);

    // Nothing of the broken one gets through any more.
    broken.on.onTranslatedText('en', 'late', true);
    engine.last.on.onTranslatedText('en', 'next', true);
    expect(events).toEqual(['en done.', 'en next']);
  });

  it('uses the fallback once only', async () => {
    const session = create();
    await session.start(['en']);
    engine.last.on.onError('service_outage');
    await flush();
    engine.last.on.onError('service_outage');
    await flush();
    expect(events).toEqual(['error service_outage']);
    expect(engine.sessions).toHaveLength(2);
  });

  it('does not use the fallback for a language it could not detect', async () => {
    const session = create();
    await session.start(['en']);
    engine.last.on.onError('language_undetected');
    expect(events).toEqual(['error language_undetected']);
    expect(engine.sessions).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it('does not use the fallback for an unsupported language', async () => {
    engine.targetError = new UnsupportedLanguageError('nl');
    await expect(create().start(['nl'])).rejects.toThrow(
      UnsupportedLanguageError,
    );
    expect(engine.sessions).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it('lets the fallback finish when the option breaks at the end', async () => {
    const session = create();
    await session.start(['en']);
    const ended = jest.fn();
    const end = session.endInput().then(ended);
    engine.last.on.onError('service_outage');
    await flush();
    expect(ended).not.toHaveBeenCalled();
    expect(engine.last.inputEnded).toBe(true);
    engine.last.completeOutput();
    await end;
  });

  it('gives a later target to the fallback as well', async () => {
    const session = create();
    await session.start(['en']);
    await session.addTarget('fr');
    await session.removeTarget('en');
    engine.last.on.onError('service_outage');
    await flush();
    expect([...engine.last.targets]).toEqual(['fr']);
  });

  it('closes an option that opened too late', async () => {
    const session = create();
    const starting = session.start(['en']);
    await session.close();
    await expect(starting).rejects.toThrow('Closed');
    expect(engine.last.closed).toBe(true);
    expect(engine.sessions).toHaveLength(1);
  });

  it('logs one line per session, without what was said', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const session = create();
    await session.start(['en']);
    session.sendAudio(tone(3000, 5000));
    const end = session.endInput();
    await flush();
    now.mockReturnValue(1_000_400);
    engine.last.on.onSourceText('سر', true, 'ar');
    engine.last.on.onTranslatedText('en', 'a secret', true);
    engine.last.on.onAudio('en', tone(100, 0, 24));
    now.mockReturnValue(1_000_900);
    engine.last.on.onAudio('en', tone(100, 3000, 24));
    engine.last.completeOutput();
    await end;
    await session.close();
    await session.close();

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).not.toMatch(/secret|سر/);
    expect(logged()).toEqual({
      event: 'translation_session',
      service: 'talk_translate',
      option: 'gemini-live',
      usedFallback: false,
      testUser: false,
      sourceLanguages: ['ar'],
      targetLanguages: ['en'],
      inputSeconds: 3,
      timeToFirstTextMs: 400,
      timeToFirstAudioMs: 900,
      error: null,
    });
  });
});
