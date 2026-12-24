import { Logger } from '@nestjs/common';
import type { AiServiceChoice } from '../../ai-services/ai-service-router.service';
import type { ModelSession } from '../engines/model-session';
import { tone } from '../engines/testing/fake-stt';
import type { EngineCallbacks } from '../engines/translation-engine';
import { TalkRequest, type TalkEmitter } from './talk-request';
import type { CreditUse } from './translation-credits.service';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const VOICE = tone(100, 3000, 24);

describe('TalkRequest', () => {
  let balance: number;
  let choice: AiServiceChoice;
  let on: EngineCallbacks;
  let createSession: jest.Mock;
  let session: {
    currentOption: string;
    start: jest.Mock;
    sendAudio: jest.Mock<void, [Buffer]>;
    endInput: jest.Mock;
    close: jest.Mock;
  };
  /** The credits of the request, with `balance` as what the user has left. */
  let credits: {
    use: jest.Mock<Promise<CreditUse>, [number]>;
    close: jest.Mock;
  };
  let openCredits: jest.Mock;
  let emitted: [string, object][];
  let onOver: jest.Mock;
  let request: TalkRequest;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    balance = 100;
    choice = {
      service: 'talk_translate',
      option: 'google-standard',
      fallback: null,
      isTestUser: false,
    };
    session = {
      currentOption: 'google-standard',
      start: jest.fn().mockResolvedValue(undefined),
      sendAudio: jest.fn<void, [Buffer]>(),
      endInput: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    let used = 0;
    credits = {
      use: jest.fn((total: number) => {
        const taken = Math.min(balance, total - used);
        used += taken;
        balance -= taken;
        return Promise.resolve({
          usedSeconds: used,
          remainingSeconds: balance,
        });
      }),
      close: jest.fn().mockResolvedValue(undefined),
    };
    openCredits = jest.fn().mockResolvedValue(credits);
    createSession = jest.fn((_choice, callbacks: EngineCallbacks) => {
      on = callbacks;
      return session as unknown as ModelSession;
    });
    emitted = [];
    onOver = jest.fn();
    request = new TalkRequest(
      'r1',
      'en',
      {
        minimumSeconds: 1,
        balance: () => Promise.resolve(balance),
        openCredits,
        choose: () => Promise.resolve(choice),
        createSession,
      },
      ((event, payload) => emitted.push([event, payload])) as TalkEmitter,
      onOver,
    );
  });
  afterEach(async () => {
    await request.cancel();
    jest.restoreAllMocks();
  });

  const sentMs = () =>
    session.sendAudio.mock.calls.reduce((ms, [pcm]) => ms + pcm.length / 32, 0);

  it('answers a normal request with text, audio, and the seconds left', async () => {
    await request.start();
    request.audio(0, tone(1000, 5000));
    request.audio(1, tone(400, 5000));
    on.onSourceText('مرحبا', true, 'ar');
    on.onTranslatedText('en', 'Hello', false);
    on.onAudio('en', tone(250, 0, 24));
    on.onAudio('en', VOICE);
    on.onAudio('en', VOICE);
    await request.stop();

    expect(session.start).toHaveBeenCalledWith(['en']);
    expect(emitted).toEqual([
      ['ready', { remainingSeconds: 100 }],
      ['text', { kind: 'source', text: 'مرحبا', isFinal: true }],
      ['text', { kind: 'translation', text: 'Hello', isFinal: false }],
      // The silence before the first word is gone, except its lead-in.
      ['audio', { seq: 0, pcm: Buffer.concat([tone(60, 0, 24), VOICE]) }],
      ['audio', { seq: 1, pcm: VOICE }],
      ['done', { remainingSeconds: 98 }],
    ]);
    // 1.4 seconds are two started ones.
    expect(balance).toBe(98);
    expect(credits.close.mock.calls).toEqual([['completed', false]]);
    expect(session.close).toHaveBeenCalled();
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  it('holds audio that comes before the session is ready', async () => {
    const starting = request.start();
    request.audio(0, tone(100, 5000));
    const stopping = request.stop();
    request.audio(1, tone(100, 5000));
    await starting;
    await stopping;
    expect(sentMs()).toBe(100);
    expect(emitted.map(([event]) => event)).toEqual(['ready', 'done']);
  });

  it('ignores a chunk that comes twice or late', async () => {
    await request.start();
    for (const seq of [0, 1, 1, 0, 2]) request.audio(seq, tone(100, 5000));
    expect(sentMs()).toBe(300);
  });

  it('refuses a request without balance, and opens no session', async () => {
    balance = 0;
    await request.start();
    expect(emitted).toEqual([['error', { reason: 'insufficient_credits' }]]);
    expect(createSession).not.toHaveBeenCalled();
    expect(openCredits).not.toHaveBeenCalled();
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  it('stops listening when the balance is used up, and finishes', async () => {
    balance = 2;
    await request.start();
    for (let seq = 0; seq < 30; seq++) request.audio(seq, tone(100, 5000));
    on.onTranslatedText('en', 'what fits', true);
    await flush();
    expect(sentMs()).toBe(2_000);
    expect(session.endInput).toHaveBeenCalledTimes(1);
    expect(balance).toBe(0);
    expect(credits.close.mock.calls).toEqual([['credits_exhausted', false]]);
    expect(emitted.map(([event]) => event)).toEqual(['ready', 'text', 'error']);
    expect(emitted[2][1]).toEqual({ reason: 'insufficient_credits' });
  });

  it('counts each second when it starts', async () => {
    await request.start();
    for (let seq = 0; seq < 32; seq++) {
      request.audio(seq, tone(100, 5000));
      await flush();
    }
    expect(credits.use.mock.calls).toEqual([[1], [2], [3], [4]]);
    expect(balance).toBe(96);
    await request.stop();
    expect(emitted.at(-1)).toEqual(['done', { remainingSeconds: 96 }]);
  });

  it('notices when a call uses the same balance', async () => {
    await request.start();
    for (let seq = 0; seq < 15; seq++) request.audio(seq, tone(1000, 5000));
    await flush();
    balance = 5;
    for (let seq = 15; seq < 30; seq++) {
      request.audio(seq, tone(1000, 5000));
      await flush();
    }
    expect(sentMs()).toBe(20_000);
    expect(balance).toBe(0);
    expect(emitted.at(-1)).toEqual([
      'error',
      { reason: 'insufficient_credits' },
    ]);
  });

  it('goes on when the user gets minutes meanwhile', async () => {
    balance = 3;
    await request.start();
    request.audio(0, tone(1000, 5000));
    balance += 60;
    await flush();
    request.audio(1, tone(1000, 5000));
    await flush();
    for (let seq = 2; seq < 5; seq++) request.audio(seq, tone(1000, 5000));
    await request.stop();
    expect(sentMs()).toBe(5_000);
    expect(emitted.at(-1)).toEqual(['done', { remainingSeconds: 58 }]);
  });

  it('shows test users which model answers', async () => {
    choice = { ...choice, option: 'google-plus', isTestUser: true };
    session.currentOption = 'google-plus';
    await request.start();
    expect(emitted).toEqual([
      ['ready', { remainingSeconds: 100, model: 'google-plus' }],
    ]);
  });

  it('reports an outage at the start, without a charge', async () => {
    session.start.mockRejectedValue(new Error('down'));
    request.audio(0, tone(1000, 5000));
    await request.start();
    await request.stop();
    expect(emitted).toEqual([['error', { reason: 'service_outage' }]]);
    // Free: `true`.
    expect(credits.close.mock.calls).toEqual([['service_error', true]]);
    expect(session.close).toHaveBeenCalled();
  });

  it('reports an outage in the middle once', async () => {
    await request.start();
    request.audio(0, tone(1000, 5000));
    on.onError('service_outage');
    on.onTranslatedText('en', 'late', true);
    on.onError('service_outage');
    await request.stop();
    await flush();
    expect(emitted.slice(1)).toEqual([['error', { reason: 'service_outage' }]]);
    expect(credits.close.mock.calls).toEqual([['service_error', true]]);
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  it('charges a request that broke after a part of the translation', async () => {
    await request.start();
    request.audio(0, tone(1000, 5000));
    on.onTranslatedText('en', 'Hello', false);
    on.onError('service_outage');
    await flush();
    expect(credits.close.mock.calls).toEqual([['service_error', false]]);
    expect(balance).toBe(99);
  });

  it('knows whether the fallback ran', async () => {
    await request.start();
    const [, usedFallback] = openCredits.mock.calls[0] as [
      AiServiceChoice,
      () => boolean,
    ];
    expect(usedFallback()).toBe(false);
    session.currentOption = 'gemini-live';
    expect(usedFallback()).toBe(true);
  });

  it('sends nothing after cancel, and charges what was said', async () => {
    await request.start();
    request.audio(0, tone(500, 5000));
    await request.cancel();
    on.onTranslatedText('en', 'late', true);
    request.audio(1, tone(500, 5000));
    await request.stop();
    expect(emitted.map(([event]) => event)).toEqual(['ready']);
    expect(balance).toBe(99);
    expect(credits.close.mock.calls).toEqual([['cancelled', false]]);
    expect(session.close).toHaveBeenCalled();
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  it('opens nothing when cancelled at once', async () => {
    const starting = request.start();
    await request.cancel();
    await starting;
    expect(createSession).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it('closes the credits when cancelled while they open', async () => {
    const starting = request.start();
    while (openCredits.mock.calls.length === 0) await Promise.resolve();
    await request.cancel();
    await starting;
    expect(createSession).not.toHaveBeenCalled();
    expect(credits.close).toHaveBeenCalledWith('cancelled', false);
    const [, usedFallback] = openCredits.mock.calls[0] as [
      AiServiceChoice,
      () => boolean,
    ];
    expect(usedFallback()).toBe(false);
  });

  it('ends a request that the app forgot', async () => {
    jest.useFakeTimers();
    try {
      await request.start();
      request.audio(0, tone(100, 5000));
      await jest.advanceTimersByTimeAsync(29_000);
      expect(onOver).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(emitted.at(-1)).toEqual(['error', { reason: 'service_outage' }]);
      expect(onOver).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('still answers when the seconds cannot be counted', async () => {
    credits.use.mockRejectedValue(new Error('Redis is down'));
    await request.start();
    request.audio(0, tone(1000, 5000));
    await request.stop();
    expect(emitted.at(-1)?.[0]).toBe('done');
  });
});
