import {
  ConflictException,
  Injectable,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { ClientSession, Types } from 'mongoose';
import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import {
  AccountFrozenError,
  InsufficientBalanceError,
  LedgerInvariantError,
} from '../../wallet/ledger.errors';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';
import { WALLET_TOP_UP_PURPOSE } from './wallet-refund.constants';
import { WalletRefundsService } from './wallet-refunds.service';

export { WALLET_TOP_UP_PURPOSE };

/** The wallet's own words for a frozen wallet (see wallet-dev.controller). */
const FROZEN_MESSAGE =
  'This wallet is frozen while the account is a linked child';

function frozenWallet(): ConflictException {
  return new ConflictException({
    message: FROZEN_MESSAGE,
    error: 'ACCOUNT_FROZEN',
  });
}

/** Adds a paid top-up to the user's Ciro wallet. */
@Injectable()
export class WalletTopUpHandler implements PaymentHandler, OnModuleInit {
  readonly purpose = WALLET_TOP_UP_PURPOSE;
  readonly description = 'Ciro wallet top-up';
  readonly defaultProvider = 'edfapay';

  constructor(
    private readonly registry: PaymentHandlerRegistry,
    private readonly wallet: WalletService,
    // Optional for test setups built by hand: without it every refund is
    // taken from the wallet, as before wallet refund requests existed.
    @Optional() private readonly refunds?: WalletRefundsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  /**
   * A linked child's own wallet is frozen (FR-008): refuse before the child
   * pays, because the money could not be added.
   */
  async canStart(userId: string): Promise<void> {
    const userWallet = await this.wallet.findUserWallet(userId);
    if (userWallet?.frozen) throw frozenWallet();
  }

  /**
   * Adds the top-up from the account the money arrived in: gateway_clearing
   * for EdfaPay, simulation_funding for the mock.
   */
  async onPaid(
    payment: PaymentDocument,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void> {
    const userWallet = await this.wallet.getOrCreateUserWallet(
      payment.user,
      session,
    );
    try {
      await this.wallet.transfer(
        {
          type: EntryType.TOP_UP,
          fromAccountId: fundsAccountId,
          toAccountId: userWallet._id,
          amountHalalas: payment.amountHalalas,
          // The ledger key stays the one top-ups used before the payments
          // module, so a payment can never be credited twice.
          idempotencyKey: `edfapay-top-up:${payment._id}`,
          initiator: { kind: 'system' },
        },
        session,
      );
    } catch (error) {
      // Retrying cannot help with these: a person reviews the payment.
      if (error instanceof AccountFrozenError) {
        throw new PaymentHandlerRefusal('ACCOUNT_FROZEN', FROZEN_MESSAGE);
      }
      if (error instanceof LedgerInvariantError) {
        throw new PaymentHandlerRefusal('LEDGER_INVARIANT', error.message);
      }
      throw error;
    }
  }

  /**
   * Takes a refund made in EdfaPay's dashboard back out of the wallet, to
   * the account the money arrived in. 409 when the wallet holds less, or is
   * frozen.
   *
   * When the user asked for their whole balance back, the money of this
   * top-up waits in the holding account, so it is taken from there, and the
   * request's line is settled.
   */
  async onRefunded(
    payment: PaymentDocument,
    amountHalalas: number,
    refundKey: string,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void> {
    const fromAccountId =
      (await this.refunds?.claimCardRefund(
        payment._id,
        amountHalalas,
        session,
      )) ?? (await this.wallet.findUserWallet(payment.user, session))?._id;
    if (!fromAccountId) throw insufficientBalance();
    try {
      await this.wallet.transfer(
        {
          type: EntryType.TOP_UP_REFUND,
          fromAccountId,
          toAccountId: fundsAccountId,
          amountHalalas,
          idempotencyKey: `top-up-refund:${payment._id}:${refundKey}`,
          initiator: { kind: 'system' },
        },
        session,
      );
    } catch (error) {
      if (error instanceof InsufficientBalanceError) {
        throw insufficientBalance();
      }
      if (error instanceof AccountFrozenError) throw frozenWallet();
      throw error;
    }
  }

  /** The refund may have been the last one of a wallet refund request. */
  async afterRefunded(payment: PaymentDocument): Promise<void> {
    await this.refunds?.notifyCompleted({ paymentId: payment._id });
  }
}

function insufficientBalance(): ConflictException {
  return new ConflictException({
    message: 'The wallet holds less than the refunded amount',
    error: 'INSUFFICIENT_BALANCE',
  });
}
