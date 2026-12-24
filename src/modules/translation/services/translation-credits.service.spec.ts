import { Logger } from '@nestjs/common';
import type { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import type {
  StartSessionInput,
  TranslationUsageRepository,
} from '../repositories/translation-usage.repository';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import { TranslationCreditsService } from './translation-credits.service';
import type { TranslationStateService } from './translation-state.service';

const USER = 'user1';

const input: StartSessionInput = {
  listenerId: USER,
  roomId: 'room1',
  speakerId: 'speakerA',
  targetLanguage: 'es',
  service: 'call_captions',
  option: 'google-standard',
  mode: 'captions',
};

describe('TranslationCreditsService', () => {
  let service: TranslationCreditsService;
  /** What the database holds. */
  let balance: number;
  /** What Redis holds: session ID to seconds. */
  let used: Map<string, number>;
  let steps: string[];
  let consume: jest.Mock;
  let usage: {
    startSession: jest.Mock;
    flushConsumption: jest.Mock;
    finalizeSession: jest.Mock;
    findAbandoned: jest.Mock;
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    balance = 100;
    used = new Map();
    steps = [];
    const usedTotal = () => [...used.values()].reduce((sum, s) => sum + s, 0);
    consume = jest.fn(({ units }: { units: number }) => {
      steps.push('consume');
      balance -= Math.min(balance, units);
      return Promise.resolve({ balanceUnits: balance });
    });
    let sessions = 0;
    usage = {
      startSession: jest.fn(() => Promise.resolve({ _id: `s${++sessions}` })),
      flushConsumption: jest.fn().mockResolvedValue(undefined),
      finalizeSession: jest.fn(() => {
        steps.push('finalize');
        return Promise.resolve();
      }),
      findAbandoned: jest.fn().mockResolvedValue([]),
    };
    service = new TranslationCreditsService(
      {
        getUsedSeconds: () => Promise.resolve(usedTotal()),
        takeSeconds: (
          _user: string,
          sessionId: string,
          seconds: number,
          balanceSeconds: number,
        ) => {
          const left = Math.max(0, balanceSeconds - usedTotal());
          const taken = Math.min(left, seconds);
          used.set(sessionId, (used.get(sessionId) ?? 0) + taken);
          return Promise.resolve({ taken, remaining: left - taken });
        },
        releaseSeconds: (_user: string, sessionId: string) => {
          steps.push('release');
          used.delete(sessionId);
          return Promise.resolve();
        },
      } as unknown as TranslationStateService,
      {
        getBalance: () => Promise.resolve({ balanceUnits: balance }),
        consume,
      } as unknown as SubscriptionsService,
      usage as unknown as TranslationUsageRepository,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const open = (usedFallback = false) =>
    service.open(input, () => usedFallback);

  it('shares one balance between the sessions of a user', async () => {
    const [first, second, third] = [await open(), await open(), await open()];
    balance = 4;
    await expect(first.use(1)).resolves.toMatchObject({ remainingSeconds: 3 });
    await expect(second.use(1)).resolves.toMatchObject({ remainingSeconds: 2 });
    await expect(third.use(1)).resolves.toMatchObject({ remainingSeconds: 1 });
    await expect(first.use(2)).resolves.toEqual({
      usedSeconds: 2,
      remainingSeconds: 0,
    });
    // Nothing is left for the others.
    await expect(second.use(2)).resolves.toEqual({
      usedSeconds: 1,
      remainingSeconds: 0,
    });
  });

  it('shows what running sessions used before the balance does', async () => {
    const session = await open();
    await session.use(30);
    expect(balance).toBe(100);
    await expect(service.remainingSeconds(USER)).resolves.toBe(70);
    await session.close(TranslationUsageEndReason.LEFT_CALL);
    expect(balance).toBe(70);
    await expect(service.remainingSeconds(USER)).resolves.toBe(70);
  });

  it('sees minutes that were added while a session runs', async () => {
    const session = await open();
    balance = 10;
    await expect(session.use(9)).resolves.toMatchObject({
      remainingSeconds: 1,
    });
    balance += 600;
    await expect(session.use(10)).resolves.toMatchObject({
      remainingSeconds: 600,
    });
  });

  it('writes one entry per session, when it ends', async () => {
    const session = await open(true);
    for (let second = 1; second <= 40; second++) await session.use(second);
    expect(consume).not.toHaveBeenCalled();
    // Saved on the way, in case the server stops.
    expect(
      usage.flushConsumption.mock.calls.map(
        ([, { secondsConsumed }]: [string, { secondsConsumed: number }]) =>
          secondsConsumed,
      ),
    ).toEqual([15, 30]);

    await session.close(TranslationUsageEndReason.USER_UNSUBSCRIBED);
    await session.close(TranslationUsageEndReason.LEFT_CALL);
    expect(consume.mock.calls).toEqual([
      [
        {
          userId: USER,
          service: 'translation',
          units: 40,
          idempotencyKey: 'translation-usage:s1',
        },
      ],
    ]);
    expect(usage.finalizeSession.mock.calls).toEqual([
      ['s1', { endReason: 'user_unsubscribed', usedFallback: true }],
    ]);
    // Never counted twice, which could end another session too soon.
    expect(steps).toEqual(['release', 'consume', 'finalize']);
  });

  it('takes nothing after the session ended', async () => {
    const session = await open();
    const closing = session.close(TranslationUsageEndReason.LEFT_CALL);
    await session.use(5);
    await closing;
    expect(used.size).toBe(0);
    expect(consume).not.toHaveBeenCalled();
  });

  it('charges nothing for a session that gave nothing', async () => {
    const session = await open();
    await session.use(20);
    await session.close(TranslationUsageEndReason.SERVICE_ERROR, true);
    expect(consume).not.toHaveBeenCalled();
    expect(usage.flushConsumption).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ secondsConsumed: 0 }),
    );
    await expect(service.remainingSeconds(USER)).resolves.toBe(100);
  });

  it('saves the captions, each counted once', async () => {
    const session = await open();
    session.recordCaption('interim', 'en-US');
    session.recordCaption('final', 'ar-EG');
    await session.use(15);
    session.changeTargetLanguage('fr');
    session.recordCaption('final', 'ar-EG');
    await session.close(TranslationUsageEndReason.LEFT_CALL);
    expect(usage.flushConsumption.mock.calls).toEqual([
      [
        's1',
        {
          secondsConsumed: 15,
          targetLanguage: 'es',
          interimDelta: 1,
          finalDelta: 1,
          detectedSourceLanguages: ['en-US', 'ar-EG'],
        },
      ],
      [
        's1',
        {
          secondsConsumed: 15,
          targetLanguage: 'fr',
          interimDelta: 0,
          finalDelta: 1,
          detectedSourceLanguages: ['en-US', 'ar-EG'],
        },
      ],
    ]);
  });

  it('leaves a session open for the sweep when it cannot be settled', async () => {
    const session = await open();
    await session.use(20);
    consume.mockRejectedValueOnce(new Error('MongoDB is down'));
    await session.close(TranslationUsageEndReason.LEFT_CALL);
    expect(usage.finalizeSession).not.toHaveBeenCalled();
  });

  it('settles what a stopped server left open', async () => {
    used.set('old', 12);
    usage.findAbandoned.mockResolvedValue([
      { _id: 'old', listenerId: USER, secondsConsumed: 10 },
      { _id: 'empty', listenerId: USER, secondsConsumed: 0 },
    ]);
    await service.settleAbandoned();
    expect(used.size).toBe(0);
    expect(consume.mock.calls).toEqual([
      [
        {
          userId: USER,
          service: 'translation',
          units: 10,
          idempotencyKey: 'translation-usage:old',
        },
      ],
    ]);
    expect(usage.finalizeSession.mock.calls).toEqual([
      ['old', { endReason: 'pipeline_torn_down' }],
      ['empty', { endReason: 'pipeline_torn_down' }],
    ]);
    const [before] = usage.findAbandoned.mock.calls[0] as [Date];
    expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(120_000);
  });

  it('goes on with the others when one session cannot be settled', async () => {
    usage.findAbandoned.mockResolvedValue([
      { _id: 'broken', listenerId: USER, secondsConsumed: 5 },
      { _id: 'fine', listenerId: USER, secondsConsumed: 5 },
    ]);
    consume.mockRejectedValueOnce(new Error('refused'));
    await service.settleAbandoned();
    expect(usage.finalizeSession.mock.calls).toEqual([
      ['fine', { endReason: 'pipeline_torn_down' }],
    ]);
  });

  it('survives a sweep that fails', async () => {
    usage.findAbandoned.mockRejectedValue(new Error('MongoDB is down'));
    await expect(service.settleAbandoned()).resolves.toBeUndefined();
  });
});
