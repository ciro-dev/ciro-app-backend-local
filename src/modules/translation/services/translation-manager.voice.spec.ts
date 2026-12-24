import { Logger } from '@nestjs/common';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import type {
  AiServiceChoice,
  AiServiceRouter,
} from '../../ai-services/ai-service-router.service';
import type { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { FakeEngine } from '../engines/testing/fake-engine';
import { tone } from '../engines/testing/fake-stt';
import { UnsupportedLanguageError } from '../engines/translation-engine';
import type { TranslationEngines } from '../engines/translation-engines';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import type { TranslationConfig } from '../translation.config';
import type { BillingTickerService } from './billing-ticker.service';
import type { CaptionDispatchService } from './caption-dispatch.service';
import type {
  SpeakerAudioCallbacks,
  SpeakerAudioService,
} from './speaker-audio.service';
import { TranslationManagerService } from './translation-manager.service';
import type { TranslationStateService } from './translation-state.service';
import type { VoicePublisherService } from './voice-publisher.service';

const SPEAKER = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const LISTENER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const CALL = `call_${SPEAKER}_${LISTENER}`;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Voice mode (Task 7), the option of each listener (Task 5), and changes. */
describe('TranslationManagerService: options and voice', () => {
  let manager: TranslationManagerService;
  let engine: FakeEngine;
  let audio: {
    identity: string;
    on: SpeakerAudioCallbacks;
    close: jest.Mock;
  }[];
  let voices: {
    identity: string;
    listenerId: string;
    open: jest.Mock;
    play: jest.Mock;
    close: jest.Mock;
  }[];
  let voiceOpens: () => Promise<void>;
  let choices: Record<string, Partial<AiServiceChoice>>;
  let resolveOption: jest.Mock;
  let billing: Record<
    'hasSession' | 'start' | 'stop' | 'updateTargetLanguage' | 'recordCaption',
    jest.Mock
  >;
  let dispatch: jest.Mock;
  let onTranslationUnavailable: jest.Mock;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    engine = new FakeEngine();
    audio = [];
    voices = [];
    voiceOpens = () => Promise.resolve();
    choices = {};
    resolveOption = jest.fn((service: string, userId: string) =>
      Promise.resolve({
        service,
        option: 'google-standard',
        fallback: null,
        isTestUser: false,
        ...choices[userId],
      }),
    );
    const sessions = new Set<string>();
    billing = {
      hasSession: jest.fn((...key: string[]) => sessions.has(key.join())),
      start: jest.fn(
        (p: { roomId: string; speakerId: string; listenerId: string }) => {
          sessions.add([p.roomId, p.speakerId, p.listenerId].join());
          return Promise.resolve();
        },
      ),
      stop: jest.fn((room: string, speaker: string, listener: string) => {
        sessions.delete([room, speaker, listener].join());
        return Promise.resolve();
      }),
      updateTargetLanguage: jest.fn(),
      recordCaption: jest.fn(),
    };
    dispatch = jest.fn().mockResolvedValue(undefined);
    const done = jest.fn().mockResolvedValue(undefined);

    manager = new TranslationManagerService(
      {
        open: (
          _room: string,
          _speaker: string,
          identity: string,
          on: SpeakerAudioCallbacks,
        ) => {
          const close = jest.fn().mockResolvedValue(undefined);
          audio.push({ identity, on, close });
          return Promise.resolve({ livekitRoom: {}, close });
        },
      } as unknown as SpeakerAudioService,
      {
        create: (
          _room: string,
          speaker: string,
          language: string,
          listenerId: string,
        ) => {
          const voice = {
            identity: `translation-voice:${speaker}:${language}`,
            listenerId,
            open: jest.fn(() => voiceOpens()),
            play: jest.fn(),
            close: jest.fn().mockResolvedValue(undefined),
          };
          voices.push(voice);
          return voice;
        },
      } as unknown as VoicePublisherService,
      { for: () => engine } as unknown as TranslationEngines,
      { resolve: resolveOption } as unknown as AiServiceRouter,
      { alert: done } as unknown as OpsAlertService,
      {
        addSubscriber: done,
        removeSubscriber: done,
        getRefCount: jest.fn().mockResolvedValue(0),
        acquireOwnership: jest.fn().mockResolvedValue(true),
        releaseOwnership: done,
        deleteSubscriptions: done,
      } as unknown as TranslationStateService,
      { dispatch } as unknown as CaptionDispatchService,
      {
        getBalance: () => Promise.resolve({ balanceUnits: 120 }),
      } as unknown as SubscriptionsService,
      billing as unknown as BillingTickerService,
      {
        idleGraceMs: 10,
        lowBalanceSeconds: 30,
        activationMinSeconds: 1,
      } as TranslationConfig,
    );
    onTranslationUnavailable = jest.fn();
    manager.setEventHandler({
      onTranslationUnavailable,
      onCreditsLow: jest.fn(),
      onCreditsExhausted: jest.fn(),
    });
  });
  afterEach(async () => {
    await manager.onModuleDestroy();
    jest.restoreAllMocks();
  });

  const subscribe = (
    language: string,
    mode?: 'captions' | 'voice',
    listener = LISTENER,
    room = CALL,
  ) => manager.subscribe(room, SPEAKER, listener, language, mode);
  const captionsTo = () =>
    dispatch.mock.calls.map(
      ([caption]: [{ listenerIdentities: string[]; text: string }]) =>
        `${caption.listenerIdentities.join()} ${caption.text}`,
    );

  describe('voice mode', () => {
    it('speaks the translation and still sends the text', async () => {
      await expect(subscribe('en', 'voice')).resolves.toEqual({
        status: 'subscribed',
        targetLanguage: 'en',
        remainingSeconds: 120,
        voiceIdentity: `translation-voice:${SPEAKER}:en`,
      });
      expect(resolveOption).toHaveBeenCalledWith('call_voice', LISTENER);
      expect(engine.last.options.wantAudio).toBe(true);
      expect(voices[0].listenerId).toBe(LISTENER);

      const pcm = tone(20, 1000, 24);
      engine.last.on.onAudio('en', pcm);
      engine.last.on.onTranslatedText('en', 'Hello', true);
      expect(voices[0].play).toHaveBeenCalledWith(pcm);
      expect(captionsTo()).toEqual([`${LISTENER} Hello`]);
    });

    it('is refused in group calls', async () => {
      await expect(
        subscribe('en', 'voice', LISTENER, 'c'.repeat(24)),
      ).resolves.toEqual({ status: 'denied', reason: 'voice_not_supported' });
      expect(engine.sessions).toHaveLength(0);
    });

    it('is refused for a language without a voice, unlike captions', async () => {
      await expect(subscribe('sw', 'voice')).resolves.toEqual({
        status: 'denied',
        reason: 'unsupported_language',
      });
      await expect(subscribe('sw')).resolves.toMatchObject({
        status: 'subscribed',
      });
      await expect(subscribe('sw', 'voice')).resolves.toMatchObject({
        status: 'denied',
      });
    });

    it('leaves the call as soon as the listener goes back to captions', async () => {
      await subscribe('en', 'voice');
      await expect(subscribe('en')).resolves.toEqual({
        status: 'subscribed',
        targetLanguage: 'en',
        remainingSeconds: 120,
      });
      expect(voices[0].close).toHaveBeenCalled();
      // Still one session, so one second per second.
      expect(billing.start).toHaveBeenCalledTimes(1);
      expect(billing.stop).not.toHaveBeenCalled();
      const [voiceSession, captionSession] = engine.sessions;
      expect(captionSession.options.wantAudio).toBe(false);
      voiceSession.on.onTranslatedText('en', 'twice', true);
      captionSession.on.onTranslatedText('en', 'once', true);
      expect(captionsTo()).toEqual([`${LISTENER} once`]);
    });

    it('gets a new voice for a new language', async () => {
      await subscribe('en', 'voice');
      await expect(subscribe('fr', 'voice')).resolves.toMatchObject({
        voiceIdentity: `translation-voice:${SPEAKER}:fr`,
      });
      expect(voices[0].close).toHaveBeenCalled();
      expect(engine.sessions).toHaveLength(1);
      expect([...engine.last.targets]).toEqual(['fr']);
    });

    it('leaves with the listener', async () => {
      await subscribe('en', 'voice');
      await manager.unsubscribe(CALL, SPEAKER, LISTENER);
      expect(voices[0].close).toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(engine.last.closed).toBe(true);
      expect(audio[0].close).toHaveBeenCalled();
    });

    it('leaves with the speaker and comes back with them', async () => {
      await subscribe('en', 'voice');
      audio[0].on.onSpeakerLeft();
      expect(voices[0].close).toHaveBeenCalled();
      audio[0].on.onSpeakerReturned();
      await flush();
      expect(voices).toHaveLength(2);
      expect(voices[1].identity).toBe(voices[0].identity);
      expect(voices[1].open).toHaveBeenCalled();
      expect(onTranslationUnavailable).not.toHaveBeenCalled();
    });

    it('ends the subscription when the voice can not join', async () => {
      voiceOpens = () => Promise.reject(new Error('no room'));
      await expect(subscribe('en', 'voice')).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'service_outage',
      });
      expect(billing.start).not.toHaveBeenCalled();
      engine.last.on.onTranslatedText('en', 'nobody listens', true);
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  describe('options', () => {
    it('gives a test user their own session, and names the model', async () => {
      choices.tester = { option: 'google-plus', isTestUser: true };
      await expect(
        subscribe('en', 'captions', 'tester'),
      ).resolves.toMatchObject({ model: 'google-plus' });
      const other = await subscribe('en');
      expect(other).not.toHaveProperty('model');
      expect(engine.sessions.map((s) => s.options.model.name)).toEqual([
        'google-plus',
        'google-standard',
      ]);
      // Two agents with one identity would throw each other out of the room.
      expect(audio[0].identity).not.toBe(audio[1].identity);
      expect(audio[1].identity).toBe(`translation-agent:${CALL}:${SPEAKER}`);
    });

    it('keeps the model of a running call when an admin changes it', async () => {
      await subscribe('en');
      choices[LISTENER] = { option: 'gemini-live' };
      await subscribe('fr');
      expect(engine.sessions).toHaveLength(1);
      expect(resolveOption).toHaveBeenCalledTimes(1);
    });

    it('refuses captions that Gemini lacks', async () => {
      choices[LISTENER] = { option: 'gemini-live' };
      await expect(subscribe('sw')).resolves.toEqual({
        status: 'denied',
        reason: 'unsupported_language',
      });
    });

    it('goes on with the fallback without telling the listener', async () => {
      choices[LISTENER] = {
        option: 'gemini-live',
        fallback: 'google-standard',
      };
      await subscribe('en');
      engine.last.on.onError('service_outage');
      await flush();
      expect(engine.last.options.model.name).toBe('google-standard');
      engine.last.on.onTranslatedText('en', 'Hello', true);
      expect(captionsTo()).toEqual([`${LISTENER} Hello`]);
      expect(onTranslationUnavailable).not.toHaveBeenCalled();
      expect(billing.stop).not.toHaveBeenCalled();
    });
  });

  describe('changes of a subscription', () => {
    it('ends it when the new language is refused, as the app shows it', async () => {
      await subscribe('en');
      engine.targetError = new UnsupportedLanguageError('xx');
      await expect(subscribe('xx')).resolves.toEqual({
        status: 'denied',
        reason: 'unsupported_language',
      });
      expect(billing.stop).toHaveBeenCalledWith(
        CALL,
        SPEAKER,
        LISTENER,
        TranslationUsageEndReason.SERVICE_ERROR,
      );
      engine.last.on.onTranslatedText('en', 'nobody listens', true);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('answers only the last of two quick changes', async () => {
      const results = await Promise.all([subscribe('en'), subscribe('fr')]);
      expect(results.map((r) => r.status)).toEqual([
        'superseded',
        'subscribed',
      ]);
      expect(engine.sessions).toHaveLength(1);
      expect([...engine.last.targets]).toEqual(['fr']);
      expect(billing.start).toHaveBeenCalledTimes(1);
    });

    it('does not start after an unsubscribe during the start', async () => {
      let opened: () => void = () => undefined;
      voiceOpens = () => new Promise((resolve) => (opened = resolve));
      const subscribing = subscribe('en', 'voice');
      await flush();
      await manager.unsubscribe(CALL, SPEAKER, LISTENER);
      opened();
      await expect(subscribing).resolves.toEqual({ status: 'superseded' });
      expect(voices[0].close).toHaveBeenCalled();
      expect(billing.start).not.toHaveBeenCalled();
    });
  });
});
