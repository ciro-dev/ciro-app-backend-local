import type { v1 } from '@google-cloud/speech';
import { AiServiceChecks } from '../../ai-services/ai-service-checks.service';
import type { TranslationService } from '../services/translation.service';
import { EngineChecks } from './engine-checks.service';
import type { GoogleVoiceService } from './google/google-voice.service';
import { FakeEngine, FakeEngineSession } from './testing/fake-engine';
import { tone } from './testing/fake-stt';
import type { TranslationEngines } from './translation-engines';

describe('EngineChecks', () => {
  let checks: AiServiceChecks;
  let engine: FakeEngine;
  let synthesize: jest.Mock;
  let recognize: jest.Mock;
  let translate: jest.Mock;

  beforeEach(() => {
    checks = new AiServiceChecks();
    engine = new FakeEngine();
    synthesize = jest.fn().mockResolvedValue(tone(300, 3000, 24));
    recognize = jest.fn().mockResolvedValue([{ results: [{}] }]);
    translate = jest.fn().mockResolvedValue({ text: 'x' });
    new EngineChecks(
      checks,
      { for: () => engine } as unknown as TranslationEngines,
      { synthesize } as unknown as GoogleVoiceService,
      { translate } as unknown as TranslationService,
      { recognize } as unknown as v1.SpeechClient,
    ).onModuleInit();
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['google-standard', 'wavenet', 'nmt'],
    ['google-plus', 'chirp3-hd', 'translation-llm'],
  ])('tries every model of %s', async (option, voice, model) => {
    for (const service of [
      'call_captions',
      'call_voice',
      'talk_translate',
    ] as const) {
      await expect(checks.run(service, option)).resolves.toBeNull();
    }
    expect(synthesize).toHaveBeenLastCalledWith(
      expect.any(String),
      'en',
      voice,
    );
    expect(translate).toHaveBeenLastCalledWith(
      expect.any(String),
      'ar',
      'en',
      model,
    );
    expect(recognize).toHaveBeenCalledTimes(3);
  });

  it("returns Google's own reason", async () => {
    translate.mockRejectedValue(new Error('7 PERMISSION_DENIED'));
    await expect(checks.run('call_voice', 'google-plus')).resolves.toBe(
      'Translation: 7 PERMISSION_DENIED',
    );
  });

  it('asks Gemini for text and voice', async () => {
    const answer = jest
      .spyOn(FakeEngineSession.prototype, 'endInput')
      .mockImplementation(function (this: FakeEngineSession) {
        this.on.onTranslatedText('ar', 'x', true);
        this.on.onAudio('ar', tone(20, 3000, 24));
        return Promise.resolve();
      });
    await expect(checks.run('call_voice', 'gemini-live')).resolves.toBeNull();
    expect(engine.last.audio.length).toBeGreaterThan(0);
    expect(engine.last.closed).toBe(true);

    answer.mockImplementation(function (this: FakeEngineSession) {
      this.on.onTranslatedText('ar', 'x', true);
      return Promise.resolve();
    });
    await expect(checks.run('call_voice', 'gemini-live')).resolves.toBe(
      'Gemini: It returned no audio',
    );
  });
});
