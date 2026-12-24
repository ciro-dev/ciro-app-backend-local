import { Logger } from '@nestjs/common';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { AiServiceChecks } from '../../ai-services/ai-service-checks.service';
import type { AiServiceRouter } from '../../ai-services/ai-service-router.service';
import { RoutedModerationProvider } from './routed.provider';
import type { SightengineModerationProvider } from './sightengine.provider';
import type { StubModerationProvider } from './stub.provider';

describe('RoutedModerationProvider', () => {
  const resolve = jest.fn();
  const alert = jest.fn();
  const sightengine = { analyze: jest.fn(), check: jest.fn() };
  const stub = { analyze: jest.fn() };
  let checks: AiServiceChecks;
  let provider: RoutedModerationProvider;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    alert.mockResolvedValue(undefined);
    sightengine.analyze.mockResolvedValue({ verdict: 'flagged' });
    stub.analyze.mockResolvedValue({ verdict: 'clean' });
    checks = new AiServiceChecks();
    provider = new RoutedModerationProvider(
      { resolve } as unknown as AiServiceRouter,
      checks,
      { alert } as unknown as OpsAlertService,
      sightengine as unknown as SightengineModerationProvider,
      stub as unknown as StubModerationProvider,
    );
    provider.onModuleInit();
  });
  afterEach(() => jest.restoreAllMocks());

  it('chooses for each reel, so a change needs no restart', async () => {
    resolve.mockResolvedValue({ option: 'stub', fallback: null });
    await expect(provider.analyze('a.mp4', 'text', 'c1')).resolves.toEqual({
      verdict: 'clean',
    });
    expect(resolve).toHaveBeenCalledWith('reels_moderation', 'c1');

    resolve.mockResolvedValue({ option: 'sightengine', fallback: null });
    await expect(provider.analyze('a.mp4', 'text', 'c1')).resolves.toEqual({
      verdict: 'flagged',
    });
    expect(sightengine.analyze).toHaveBeenCalledWith('a.mp4', 'text');
  });

  it('fails without a fallback, so the reel stays pending', async () => {
    resolve.mockResolvedValue({ option: 'sightengine', fallback: null });
    sightengine.analyze.mockRejectedValue(new Error('timeout'));
    await expect(provider.analyze('a.mp4', '', 'c1')).rejects.toThrow(
      'timeout',
    );
    expect(stub.analyze).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('uses a fallback that an admin set, and alerts', async () => {
    resolve.mockResolvedValue({ option: 'stub', fallback: 'sightengine' });
    stub.analyze.mockRejectedValue(new Error('broken'));
    await expect(provider.analyze('a.mp4', '', 'c1')).resolves.toEqual({
      verdict: 'flagged',
    });
    expect(alert).toHaveBeenCalledWith(
      'AI_SERVICE_FAILED',
      'reels_moderation failed on stub: broken',
      { service: 'reels_moderation', option: 'stub', fallback: 'sightengine' },
    );
  });

  it("checks Sightengine's credentials before a switch to it", async () => {
    sightengine.check.mockRejectedValue(new Error('not configured'));
    await expect(checks.run('reels_moderation', 'sightengine')).resolves.toBe(
      'not configured',
    );
    await expect(checks.run('reels_moderation', 'stub')).resolves.toBeNull();
  });
});
