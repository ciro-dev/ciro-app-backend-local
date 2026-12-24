import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AiServiceRouter } from './ai-service-router.service';
import type { AiServicesRepository } from './ai-services.repository';
import type { AiServiceConfig } from './schemas/ai-service-config.schema';

const record = (changes: Partial<AiServiceConfig>): AiServiceConfig => ({
  service: 'call_voice',
  option: 'google-standard',
  fallback: null,
  testOption: null,
  testUsers: [],
  version: 1,
  updatedBy: null,
  ...changes,
});

describe('AiServiceRouter', () => {
  let findAll: jest.Mock;
  let createMissing: jest.Mock;
  let env: Record<string, string>;
  let router: AiServiceRouter;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    findAll = jest.fn().mockResolvedValue([]);
    createMissing = jest.fn().mockResolvedValue(undefined);
    env = {};
    router = new AiServiceRouter(
      { findAll, createMissing } as unknown as AiServicesRepository,
      { get: (name: string) => env[name] } as unknown as ConfigService,
    );
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const optionFor = async (userId: string) =>
    (await router.resolve('call_voice', userId)).option;

  it('gives test users the test option without a fallback', async () => {
    findAll.mockResolvedValue([
      record({
        option: 'gemini-live',
        fallback: 'google-standard',
        testOption: 'google-plus',
        testUsers: ['tester'],
      }),
    ]);
    await expect(router.resolve('call_voice', 'tester')).resolves.toEqual({
      service: 'call_voice',
      option: 'google-plus',
      fallback: null,
      isTestUser: true,
    });
    await expect(router.resolve('call_voice', 'other')).resolves.toEqual({
      service: 'call_voice',
      option: 'gemini-live',
      fallback: 'google-standard',
      isTestUser: false,
    });
  });

  it('treats a test user as everyone else while there is no test option', async () => {
    findAll.mockResolvedValue([record({ testUsers: ['tester'] })]);
    await expect(router.resolve('call_voice', 'tester')).resolves.toMatchObject(
      { option: 'google-standard', isTestUser: false },
    );
  });

  it('sees a change within 30 seconds, and reads no more often', async () => {
    findAll.mockResolvedValue([record({})]);
    expect(await optionFor('u')).toBe('google-standard');
    findAll.mockResolvedValue([record({ option: 'gemini-live' })]);
    jest.advanceTimersByTime(29_000);
    expect(await optionFor('u')).toBe('google-standard');
    expect(findAll).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1_000);
    expect(await optionFor('u')).toBe('gemini-live');
  });

  it('sees a change of this server at once', async () => {
    findAll.mockResolvedValue([record({})]);
    await optionFor('u');
    findAll.mockResolvedValue([record({ option: 'gemini-live' })]);
    router.forget();
    expect(await optionFor('u')).toBe('gemini-live');
  });

  it('keeps the last known choice while MongoDB is unreachable', async () => {
    findAll.mockResolvedValue([record({ option: 'gemini-live' })]);
    await optionFor('u');
    findAll.mockRejectedValue(new Error('no connection'));
    jest.advanceTimersByTime(30_000);
    expect(await optionFor('u')).toBe('gemini-live');
  });

  it('runs on the default when it never reached MongoDB', async () => {
    createMissing.mockRejectedValue(new Error('no connection'));
    findAll.mockRejectedValue(new Error('no connection'));
    await expect(router.onModuleInit()).resolves.toBeUndefined();
    expect(await optionFor('u')).toBe('google-standard');
  });

  it('does not wait longer than 2 seconds for a read that hangs', async () => {
    findAll.mockReturnValue(new Promise(() => undefined));
    const option = optionFor('u');
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(option).resolves.toBe('google-standard');
  });

  it('reads once for many sessions that start together', async () => {
    await Promise.all(['a', 'b', 'c'].map(optionFor));
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{}, 'stub'],
    [{ MODERATION_PROVIDER: 'sightengine' }, 'sightengine'],
    [{ MODERATION_PROVIDER: 'unknown' }, 'stub'],
    [{ NODE_ENV: 'production' }, 'sightengine'],
    [{ NODE_ENV: 'production', MODERATION_PROVIDER: 'stub' }, 'sightengine'],
  ])('creates the missing records: %j', async (values, moderation) => {
    env = values;
    await router.onModuleInit();
    expect(createMissing.mock.calls).toEqual([
      ['call_captions', 'google-standard'],
      ['call_voice', 'google-standard'],
      ['talk_translate', 'google-standard'],
      ['reels_moderation', moderation],
    ]);
  });
});
