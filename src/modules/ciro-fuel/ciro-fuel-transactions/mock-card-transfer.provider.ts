import { Logger, Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CIRO_FUEL_TRANSFER_PROVIDER,
  CiroFuelTransferProvider,
  CiroFuelTransferRequest,
  CiroFuelTransferResult,
} from './payment-transfer.provider';

/**
 * Stand-in until a real card transfer provider exists. Always succeeds and
 * moves nothing; a real provider maps the owner and station ids to cards.
 */
export class MockCardTransferProvider implements CiroFuelTransferProvider {
  constructor(readonly available: boolean) {}

  transfer(request: CiroFuelTransferRequest): Promise<CiroFuelTransferResult> {
    return Promise.resolve({
      providerReference: `mock-${request.idempotencyKey}`,
    });
  }
}

/**
 * Binds the transfer provider. Only the mock exists today. In production it
 * is unavailable, so fuel payments are refused before the wallet is charged,
 * and an error is logged at boot so the gap is visible.
 */
export const ciroFuelTransferProvider: Provider = {
  provide: CIRO_FUEL_TRANSFER_PROVIDER,
  inject: [ConfigService],
  useFactory: (config: ConfigService): CiroFuelTransferProvider => {
    const production = config.get<string>('NODE_ENV') === 'production';
    if (production) {
      new Logger('CiroFuelTransferProvider').error(
        'No real card transfer provider is configured: Ciro Fuel payments are refused',
      );
    }
    return new MockCardTransferProvider(!production);
  },
};
