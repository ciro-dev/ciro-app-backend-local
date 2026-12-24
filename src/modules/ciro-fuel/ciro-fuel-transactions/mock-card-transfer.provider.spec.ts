import { Logger } from '@nestjs/common';
import type { FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MockCardTransferProvider,
  ciroFuelTransferProvider,
} from './mock-card-transfer.provider';
import type { CiroFuelTransferProvider } from './payment-transfer.provider';

describe('ciroFuelTransferProvider', () => {
  let errorLog: jest.SpyInstance;

  const build = (nodeEnv: string | undefined): CiroFuelTransferProvider => {
    const config = {
      get: jest.fn((key: string) => (key === 'NODE_ENV' ? nodeEnv : undefined)),
    };
    const { useFactory } =
      ciroFuelTransferProvider as FactoryProvider<CiroFuelTransferProvider>;
    return useFactory(
      config as unknown as ConfigService,
    ) as CiroFuelTransferProvider;
  };

  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  it('is unavailable in production, so fuel payments are refused, and says why', () => {
    const provider = build('production');

    expect(provider).toBeInstanceOf(MockCardTransferProvider);
    expect(provider.available).toBe(false);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('Ciro Fuel payments are refused'),
    );
  });

  it.each(['development', 'test', 'staging', undefined])(
    'stays available when NODE_ENV is %s',
    (nodeEnv) => {
      const provider = build(nodeEnv);

      expect(provider.available).toBe(true);
      expect(errorLog).not.toHaveBeenCalled();
    },
  );
});

describe('MockCardTransferProvider', () => {
  it('moves nothing and answers with a mock reference', async () => {
    await expect(
      new MockCardTransferProvider(true).transfer({
        ownerId: 'owner',
        stationId: 'station',
        amountMinor: 1234,
        currency: 'SAR',
        idempotencyKey: 'tx-1',
      }),
    ).resolves.toEqual({ providerReference: 'mock-tx-1' });
  });
});
