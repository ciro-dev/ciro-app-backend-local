import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SystemAccountCode } from '../../wallet/schemas/ledger-account.schema';
import type {
  PaymentProvider,
  PaymentStartOutcome,
  PreparedPayment,
} from '../payment-provider';
import type { PaymentDocument } from '../schemas/payment.schema';

/**
 * Pays at once, with no money arriving, so a service can be tested before a
 * real provider exists. Choose it with PAYMENT_PROVIDER_<PURPOSE>=mock.
 * The server refuses to start with it in production. Its payments come from
 * the test-money account, so they never mix with real money.
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider<void> {
  readonly name = 'mock';
  readonly ledgerAccount: SystemAccountCode = 'simulation_funding';

  constructor(private readonly config: ConfigService) {}

  /** A second guard after the startup check. */
  prepare(): Promise<PreparedPayment<void>> {
    if (this.config.get<string>('NODE_ENV') === 'production') {
      return Promise.reject(
        new ServiceUnavailableException(
          'The mock payment provider is refused in production',
        ),
      );
    }
    return Promise.resolve({ data: undefined });
  }

  start(payment: PaymentDocument): Promise<PaymentStartOutcome> {
    return Promise.resolve({
      kind: 'paid',
      providerStatus: 'paid',
      providerTransactionId: `mock-${payment._id}`,
    });
  }
}
