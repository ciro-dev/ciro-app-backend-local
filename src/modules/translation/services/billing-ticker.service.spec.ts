import { Logger } from '@nestjs/common';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import type { TranslationConfig } from '../translation.config';
import {
  BillingTickerService,
  type BillingSessionParams,
} from './billing-ticker.service';
import type { TranslationCreditsService } from './translation-credits.service';

const params: BillingSessionParams = {
  listenerId: 'listener1',
  roomId: 'room1',
  speakerId: 'speakerA',
  targetLanguage: 'es',
  service: 'call_captions',
  option: 'google-standard',
  mode: 'captions',
  usedFallback: () => false,
};

describe('BillingTickerService', () => {
  let service: BillingTickerService;
  let balance: number;
  let credits: { open: jest.Mock };
  let sessions: {
    id: string;
    use: jest.Mock;
    close: jest.Mock;
    recordCaption: jest.Mock;
    changeTargetLanguage: jest.Mock;
  }[];
  let callbacks: { onCreditsLow: jest.Mock; onExhausted: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    balance = 100;
    sessions = [];
    credits = {
      open: jest.fn(() => {
        let used = 0;
        const session = {
          id: `session-${sessions.length + 1}`,
          use: jest.fn((total: number) => {
            const taken = Math.min(balance, total - used);
            balance -= taken;
            used += taken;
            return Promise.resolve({
              usedSeconds: used,
              remainingSeconds: balance,
            });
          }),
          close: jest.fn().mockResolvedValue(undefined),
          recordCaption: jest.fn(),
          changeTargetLanguage: jest.fn(),
        };
        sessions.push(session);
        return Promise.resolve(session);
      }),
    };
    callbacks = { onCreditsLow: jest.fn(), onExhausted: jest.fn() };
    service = new BillingTickerService(
      credits as unknown as TranslationCreditsService,
      { lowBalanceSeconds: 30 } as TranslationConfig,
    );
  });
  afterEach(async () => {
    await service.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const start = (changes: Partial<BillingSessionParams> = {}) =>
    service.start({ ...params, ...changes }, callbacks);
  const stop = (endReason = TranslationUsageEndReason.USER_UNSUBSCRIBED) =>
    service.stop('room1', 'speakerA', 'listener1', endReason);

  it('takes one second per second', async () => {
    await start();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sessions[0].use.mock.calls).toEqual([[1], [2], [3], [4], [5]]);
    expect(balance).toBe(95);
  });

  it('takes a second for each speaker', async () => {
    await start();
    await start({ speakerId: 'speakerB' });
    await start({ speakerId: 'speakerC' });
    await jest.advanceTimersByTimeAsync(10_000);
    expect(balance).toBe(70);
  });

  it('ends every session of the user when their balance is used up', async () => {
    balance = 60;
    const exhausted: string[] = [];
    for (const speakerId of ['speakerA', 'speakerB', 'speakerC']) {
      await service.start(
        { ...params, speakerId },
        { ...callbacks, onExhausted: () => exhausted.push(speakerId) },
      );
    }
    await jest.advanceTimersByTimeAsync(19_000);
    expect(exhausted).toEqual([]);
    await jest.advanceTimersByTimeAsync(2_000);
    // 20 seconds each, not 60.
    expect(exhausted.sort()).toEqual(['speakerA', 'speakerB', 'speakerC']);
    expect(balance).toBe(0);
  });

  it('emits credits_low once when the balance crosses the threshold (FR-024a, SC-015)', async () => {
    balance = 32;
    await start();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(callbacks.onCreditsLow).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(callbacks.onCreditsLow.mock.calls).toEqual([[30]]);
  });

  it('emits credits_low again after the user got more minutes', async () => {
    balance = 31;
    await start();
    await jest.advanceTimersByTimeAsync(1_000);
    balance = 32;
    await jest.advanceTimersByTimeAsync(2_000);
    expect(callbacks.onCreditsLow.mock.calls).toEqual([[30], [30]]);
  });

  it('ends the session at zero, and then reports it (FR-023, FR-024, SC-012)', async () => {
    balance = 3;
    await start();
    callbacks.onExhausted.mockImplementation(() =>
      expect(sessions[0].close).toHaveBeenCalled(),
    );
    await jest.advanceTimersByTimeAsync(10_000);
    expect(callbacks.onExhausted).toHaveBeenCalledTimes(1);
    expect(sessions[0].use).toHaveBeenCalledTimes(3);
    expect(sessions[0].close.mock.calls).toEqual([
      [TranslationUsageEndReason.CREDITS_EXHAUSTED],
    ]);
  });

  it('charges nothing after the listener left', async () => {
    await start();
    await jest.advanceTimersByTimeAsync(2_000);
    await stop(TranslationUsageEndReason.LEFT_CALL);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sessions[0].use).toHaveBeenCalledTimes(2);
    expect(sessions[0].close.mock.calls).toEqual([
      [TranslationUsageEndReason.LEFT_CALL],
    ]);
  });

  it('asks for a second again when it could not be taken', async () => {
    await start();
    sessions[0].use.mockRejectedValueOnce(new Error('Redis is down'));
    await jest.advanceTimersByTimeAsync(3_000);
    expect(sessions[0].use.mock.calls).toEqual([[1], [2], [3]]);
    expect(balance).toBe(97);
    expect(callbacks.onExhausted).not.toHaveBeenCalled();
  });

  it('opens one session for two starts at the same time', async () => {
    await Promise.all([start(), start()]);
    expect(sessions).toHaveLength(1);
  });

  it('keeps the session when only the language changes', async () => {
    await start();
    await start({ targetLanguage: 'fr' });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].changeTargetLanguage).toHaveBeenCalledWith('fr');
    expect(sessions[0].close).not.toHaveBeenCalled();
  });

  it('starts a new session when the listener changes to voice', async () => {
    await start();
    await jest.advanceTimersByTimeAsync(2_000);
    await start({
      service: 'call_voice',
      option: 'gemini-live',
      mode: 'voice',
    });
    await jest.advanceTimersByTimeAsync(3_000);
    expect(sessions[0].close.mock.calls).toEqual([
      [TranslationUsageEndReason.MODE_CHANGED],
    ]);
    expect(sessions[0].use).toHaveBeenCalledTimes(2);
    expect(sessions[1].use).toHaveBeenCalledTimes(3);
    expect(credits.open).toHaveBeenLastCalledWith(
      expect.objectContaining({
        service: 'call_voice',
        option: 'gemini-live',
        mode: 'voice',
      }),
      params.usedFallback,
    );
    expect(balance).toBe(95);
  });

  it('starts again after a start that failed', async () => {
    credits.open.mockRejectedValueOnce(new Error('MongoDB is down'));
    await expect(start()).rejects.toThrow('MongoDB is down');
    await start();
    expect(sessions).toHaveLength(1);
  });

  it('counts captions for the right session', async () => {
    await start();
    service.recordCaption('room1', 'speakerA', 'listener1', 'final', 'ar-EG');
    service.recordCaption('room1', 'speakerB', 'listener1', 'final', 'ar-EG');
    expect(sessions[0].recordCaption.mock.calls).toEqual([['final', 'ar-EG']]);
  });

  it('settles running sessions when the server stops', async () => {
    await start();
    await service.onModuleDestroy();
    expect(sessions[0].close.mock.calls).toEqual([
      [TranslationUsageEndReason.PIPELINE_TORN_DOWN],
    ]);
  });
});
