import { Injectable, OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongoose';
import {
  PaymentHandler,
  PaymentHandlerRegistry,
} from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';

export const WALLET_TOP_UP_PURPOSE = 'wallet_top_up';

/** Adds a paid top-up to the user's Ciro wallet. */
@Injectable()
export class WalletTopUpHandler implements PaymentHandler, OnModuleInit {
  readonly purpose = WALLET_TOP_UP_PURPOSE;
  readonly description = 'Ciro wallet top-up';
  readonly defaultProvider = 'edfapay';

  constructor(
    private readonly registry: PaymentHandlerRegistry,
    private readonly wallet: WalletService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  // Nothing to check yet. Payment task 3 refuses a frozen wallet here.
  canStart(): Promise<void> {
    return Promise.resolve();
  }

  async onPaid(
    payment: PaymentDocument,
    session: ClientSession,
  ): Promise<void> {
    const fundingAccountId =
      await this.wallet.getSystemAccount('card_settlement');
    const userWallet = await this.wallet.getOrCreateUserWallet(
      payment.user,
      session,
    );
    await this.wallet.transfer(
      {
        type: EntryType.TOP_UP,
        fromAccountId: fundingAccountId,
        toAccountId: userWallet._id,
        amountHalalas: payment.amountHalalas,
        // The ledger key stays the one top-ups used before the payments
        // module, so a payment can never be credited twice.
        idempotencyKey: `edfapay-top-up:${payment._id}`,
        initiator: { kind: 'system' },
      },
      session,
    );
  }
}
