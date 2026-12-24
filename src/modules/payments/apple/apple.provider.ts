import { Inject, Injectable } from '@nestjs/common';
import type { SystemAccountCode } from '../../wallet/schemas/ledger-account.schema';
import type {
  PaymentProvider,
  PaymentStartOutcome,
  PreparedPayment,
  PreparePaymentInput,
} from '../payment-provider';
import type {
  PaymentDocument,
  PaymentPlatform,
} from '../schemas/payment.schema';
import { StoreAccountTokensRepository } from '../store-account-tokens.repository';
import {
  APPLE_CONFIG,
  assertAppleConfig,
  type AppleConfig,
} from './apple.config';

export const APPLE_PROVIDER = 'apple';

/**
 * Apple in-app purchase (Payment task 7). Nothing is sent to Apple: the app
 * buys the product in Apple's own payment sheet, with the user's account
 * token, and then reports Apple's signed transaction to
 * POST /payments/apple/transactions. Apple's notifications report the same
 * transaction, and its refunds, to POST /payments/webhook/apple.
 */
@Injectable()
export class ApplePaymentProvider implements PaymentProvider<undefined> {
  readonly name = APPLE_PROVIDER;
  readonly ledgerAccount: SystemAccountCode = 'apple_clearing';
  readonly platforms: readonly PaymentPlatform[] = ['ios'];
  readonly store = APPLE_PROVIDER;
  readonly expiresQuietly = true;

  constructor(
    private readonly tokens: StoreAccountTokensRepository,
    @Inject(APPLE_CONFIG) private readonly config: AppleConfig,
  ) {}

  /** Sandbox money is test money: it is never counted as a sale. */
  ledgerAccountFor(payment: PaymentDocument): SystemAccountCode {
    return payment.storeEnvironment === 'Sandbox'
      ? 'simulation_funding'
      : this.ledgerAccount;
  }

  assertReady(): void {
    assertAppleConfig(this.config);
  }

  async prepare(
    input: PreparePaymentInput,
  ): Promise<PreparedPayment<undefined>> {
    if (!input.storeProductId) {
      throw new Error(
        `A "${input.purpose}" payment through Apple needs the Apple product it sells`,
      );
    }
    return {
      data: undefined,
      store: {
        productId: input.storeProductId,
        accountToken: await this.tokens.tokenFor(input.userId),
      },
    };
  }

  start(): Promise<PaymentStartOutcome> {
    return Promise.resolve({ kind: 'store' });
  }
}
