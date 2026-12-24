import { Logger } from '@nestjs/common';
import type { AiServiceChoice } from '../../ai-services/ai-service-router.service';
import type { ModelSession } from '../engines/model-session';
import { tone } from '../engines/testing/fake-stt';
import type { EngineCallbacks } from '../engines/translation-engine';
import { TalkRequest, type TalkEmitter } from './talk-request';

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
  let charge: jest.Mock<Promise<number>, [number]>;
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
    charge = jest.fn((seconds: number) => {
      balance -= seconds;
      return Promise.resolve(balance);
    });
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
        charge,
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
    expect(charge.mock.calls).toEqual([[2]]);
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
    expect(charge.mock.calls).toEqual([[2]]);
    expect(emitted.map(([event]) => event)).toEqual(['ready', 'text', 'error']);
    expect(emitted[2][1]).toEqual({ reason: 'insufficient_credits' });
  });

  it('charges a long press on the way', async () => {
    await request.start();
    for (let seq = 0; seq < 32; seq++) {
      request.audio(seq, tone(1000, 5000));
      await flush();
    }
    expect(charge.mock.calls).toEqual([[15], [15]]);
    await request.stop();
    expect(charge.mock.calls).toEqual([[15], [15], [2]]);
    expect(emitted.at(-1)).toEqual(['done', { remainingSeconds: 68 }]);
  });

  it('notices when something else uses the same balance', async () => {
    await request.start();
    for (let seq = 0; seq < 15; seq++) request.audio(seq, tone(1000, 5000));
    balance = 20;
    await flush();
    // Charged 15 of the 20 that were left.
    for (let seq = 15; seq < 30; seq++) request.audio(seq, tone(1000, 5000));
    await flush();
    expect(sentMs()).toBe(20_000);
    expect(balance).toBe(0);
    expect(emitted.at(-1)).toEqual([
      'error',
      { reason: 'insufficient_credits' },
    ]);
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
    expect(charge).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
  });

  it('reports an outage in the middle once', async () => {
    await request.start();
    request.audio(0, tone(1000, 5000));
    on.onError('service_outage');
    on.onTranslatedText('en', 'late', true);
    on.onError('service_outage');
    await request.stop();
    expect(emitted.slice(1)).toEqual([['error', { reason: 'service_outage' }]]);
    expect(charge).not.toHaveBeenCalled();
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  it('sends nothing after cancel, and charges what was said', async () => {
    await request.start();
    request.audio(0, tone(500, 5000));
    await request.cancel();
    on.onTranslatedText('en', 'late', true);
    request.audio(1, tone(500, 5000));
    await request.stop();
    expect(emitted.map(([event]) => event)).toEqual(['ready']);
    expect(charge.mock.calls).toEqual([[1]]);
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

  it('still answers when the charge fails', async () => {
    charge.mockRejectedValue(new Error('MongoDB is down'));
    await request.start();
    request.audio(0, tone(1000, 5000));
    await request.stop();
    expect(emitted.at(-1)?.[0]).toBe('done');
  });
});
