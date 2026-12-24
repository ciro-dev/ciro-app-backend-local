import { AiServiceChecks } from './ai-service-checks.service';

describe('AiServiceChecks', () => {
  it('returns null for an option that works, and the reason otherwise', async () => {
    const checks = new AiServiceChecks();
    checks.register(['call_voice', 'talk_translate'], (option) =>
      option === 'gemini-live'
        ? Promise.reject(new Error('Permission denied'))
        : Promise.resolve(),
    );
    await expect(checks.run('call_voice', 'google-plus')).resolves.toBeNull();
    await expect(checks.run('talk_translate', 'gemini-live')).resolves.toBe(
      'Permission denied',
    );
    await expect(checks.run('reels_moderation', 'stub')).resolves.toMatch(
      'No check is registered',
    );
  });

  it('gives up after 20 seconds', async () => {
    jest.useFakeTimers();
    try {
      const checks = new AiServiceChecks();
      checks.register(['call_voice'], () => new Promise(() => undefined));
      const result = checks.run('call_voice', 'gemini-live');
      await jest.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toBe('No answer in 20 seconds');
    } finally {
      jest.useRealTimers();
    }
  });
});
