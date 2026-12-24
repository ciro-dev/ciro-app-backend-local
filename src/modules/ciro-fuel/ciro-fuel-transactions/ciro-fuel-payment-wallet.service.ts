import { ConflictException, Injectable } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import {
  AccountFrozenError,
  InsufficientBalanceError,
  LedgerInvariantError,
} from '../../wallet/ledger.errors';
import { LedgerEntriesRepository } from '../../wallet/repositories/ledger-entries.repository';
import type { SystemAccountCode } from '../../wallet/schemas/ledger-account.schema';
import {
  EntryType,
  LedgerEntryDocument,
} from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';

export interface FuelPaymentHold {
  attempt: number;
}

/**
 * Fuel's own ledger account: what owners paid for fuel. Holds posted to
 * card_settlement before Payment task 4 fail the entry checks here, so open
 * fuel payments are finished before that change is deployed.
 */
const FUEL_SETTLEMENT: SystemAccountCode = 'fuel_settlement';

/** The ledger refused the payment for good; retrying cannot succeed. */
export class FuelPaymentRejectedException extends ConflictException {
  constructor(
    readonly reason: PaymentFailureReason,
    message: string,
  ) {
    super(message);
  }
}

export class InsufficientFuelWalletBalanceException extends FuelPaymentRejectedException {
  constructor() {
    super(
      PaymentFailureReason.INSUFFICIENT_BALANCE,
      'Insufficient wallet balance',
    );
  }
}

function purchaseKey(transactionId: string, attempt: number): string {
  return `ciro-fuel-payment:${transactionId}:purchase:${attempt}`;
}

function reversalKey(transactionId: string, attempt: number): string {
  return `ciro-fuel-payment:${transactionId}:reversal:${attempt}`;
}

/** Ledger domain errors that end the payment, mapped to a failure reason. */
function toRejection(error: unknown): FuelPaymentRejectedException | null {
  if (error instanceof InsufficientBalanceError) {
    return new InsufficientFuelWalletBalanceException();
  }
  if (error instanceof AccountFrozenError) {
    return new FuelPaymentRejectedException(
      PaymentFailureReason.WALLET_FROZEN,
      'Wallet is frozen',
    );
  }
  if (error instanceof LedgerInvariantError) {
    return new FuelPaymentRejectedException(
      PaymentFailureReason.LEDGER_REJECTED,
      `Ledger rejected the payment: ${error.message}`,
    );
  }
  return null;
}

interface LatestHold {
  attempt: number;
  released: boolean;
}

/**
 * The owner's side of a fuel payment on the shared ledger. A hold is a
 * PURCHASE from the owner's wallet into the `fuel_settlement` account, keyed
 * by transaction and attempt; releasing it posts the matching reversal.
 */
@Injectable()
export class CiroFuelPaymentWalletService {
  constructor(
    private readonly wallet: WalletService,
    private readonly entries: LedgerEntriesRepository,
  ) {}

  /**
   * Holds the amount for this attempt, or reuses an earlier attempt's hold
   * that was never released. Throws `FuelPaymentRejectedException` when the
   * ledger refuses for good (insufficient balance, frozen wallet, invariant).
   */
  async reservePayment(
    ownerId: string,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
  ): Promise<FuelPaymentHold> {
    this.validatePayment(ownerId, transactionId, amountHalalas, attempt);
    const settlementAccountId =
      await this.wallet.getSystemAccount(FUEL_SETTLEMENT);

    try {
      return await this.wallet.runInTransaction(async (session) => {
        const owner = await this.wallet.getOrCreateUserWallet(ownerId, session);
        const latest = await this.findLatestHold(
          owner._id,
          settlementAccountId,
          transactionId,
          amountHalalas,
          attempt,
          session,
        );

        if (latest && !latest.released) return { attempt: latest.attempt };
        if (latest?.released && latest.attempt === attempt) {
          throw new ConflictException(
            'Payment attempt already released its wallet hold',
          );
        }

        const result = await this.wallet.transfer(
          {
            type: EntryType.PURCHASE,
            fromAccountId: owner._id,
            toAccountId: settlementAccountId,
            amountHalalas,
            idempotencyKey: purchaseKey(transactionId, attempt),
            initiator: { kind: 'system' },
          },
          session,
        );
        this.assertEntry(
          result.entry,
          EntryType.PURCHASE,
          owner._id,
          settlementAccountId,
          amountHalalas,
        );
        return { attempt };
      });
    } catch (error) {
      throw toRejection(error) ?? error;
    }
  }

  /**
   * Only asserts: the PURCHASE already moved the funds into the settlement
   * account, so settling checks the hold exists and was not released. Nothing
   * is posted.
   */
  async settlePayment(
    ownerId: string,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
  ): Promise<void> {
    this.validatePayment(ownerId, transactionId, amountHalalas, attempt);
    const settlementAccountId =
      await this.wallet.getSystemAccount(FUEL_SETTLEMENT);

    await this.wallet.runInTransaction(async (session) => {
      const owner = await this.wallet.getOrCreateUserWallet(ownerId, session);
      const purchase = await this.entries.findByIdempotencyKey(
        purchaseKey(transactionId, attempt),
        session,
      );
      if (!purchase) {
        throw new ConflictException('Active fuel payment hold not found');
      }
      this.assertEntry(
        purchase,
        EntryType.PURCHASE,
        owner._id,
        settlementAccountId,
        amountHalalas,
      );
      if (
        await this.entries.findByIdempotencyKey(
          reversalKey(transactionId, attempt),
          session,
        )
      ) {
        throw new ConflictException('Fuel payment hold was already released');
      }
    });
  }

  /** Releases the hold of `attempt`. Idempotent. */
  async releasePayment(
    ownerId: string,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
  ): Promise<void> {
    this.validatePayment(ownerId, transactionId, amountHalalas, attempt);
    const settlementAccountId =
      await this.wallet.getSystemAccount(FUEL_SETTLEMENT);

    await this.wallet.runInTransaction(async (session) => {
      const owner = await this.wallet.getOrCreateUserWallet(ownerId, session);
      await this.postReversal(
        owner._id,
        settlementAccountId,
        transactionId,
        amountHalalas,
        attempt,
        session,
      );
    });
  }

  /**
   * Releases whichever hold of attempts up to `attempt` is still active, if
   * any. For a payment given up on (MAX_ATTEMPTS) without knowing which
   * attempt last held funds. Returns whether a hold was released.
   */
  async releaseActiveHold(
    ownerId: string,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
  ): Promise<boolean> {
    this.validatePayment(ownerId, transactionId, amountHalalas, attempt);
    const settlementAccountId =
      await this.wallet.getSystemAccount(FUEL_SETTLEMENT);

    return this.wallet.runInTransaction(async (session) => {
      const owner = await this.wallet.getOrCreateUserWallet(ownerId, session);
      const latest = await this.findLatestHold(
        owner._id,
        settlementAccountId,
        transactionId,
        amountHalalas,
        attempt,
        session,
      );
      if (!latest || latest.released) return false;

      await this.postReversal(
        owner._id,
        settlementAccountId,
        transactionId,
        amountHalalas,
        latest.attempt,
        session,
      );
      return true;
    });
  }

  /**
   * The newest attempt, at or below `attempt`, that posted a PURCHASE, and
   * whether it was reversed. Earlier attempts are always reversed before a
   * new one holds, so only the newest can be active.
   */
  private async findLatestHold(
    ownerAccountId: Types.ObjectId,
    settlementAccountId: Types.ObjectId,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
    session: ClientSession,
  ): Promise<LatestHold | null> {
    for (let candidate = attempt; candidate > 0; candidate--) {
      const purchase = await this.entries.findByIdempotencyKey(
        purchaseKey(transactionId, candidate),
        session,
      );
      if (!purchase) continue;
      this.assertEntry(
        purchase,
        EntryType.PURCHASE,
        ownerAccountId,
        settlementAccountId,
        amountHalalas,
      );

      const reversal = await this.entries.findByIdempotencyKey(
        reversalKey(transactionId, candidate),
        session,
      );
      if (reversal) {
        this.assertEntry(
          reversal,
          EntryType.PURCHASE_REVERSAL,
          settlementAccountId,
          ownerAccountId,
          amountHalalas,
        );
      }
      return { attempt: candidate, released: !!reversal };
    }
    return null;
  }

  /** Posts the reversal of `attempt`'s hold; a no-op if already posted. */
  private async postReversal(
    ownerAccountId: Types.ObjectId,
    settlementAccountId: Types.ObjectId,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
    session: ClientSession,
  ): Promise<void> {
    const idempotencyKey = reversalKey(transactionId, attempt);
    const existingReversal = await this.entries.findByIdempotencyKey(
      idempotencyKey,
      session,
    );
    if (existingReversal) {
      this.assertEntry(
        existingReversal,
        EntryType.PURCHASE_REVERSAL,
        settlementAccountId,
        ownerAccountId,
        amountHalalas,
      );
      return;
    }

    const purchase = await this.entries.findByIdempotencyKey(
      purchaseKey(transactionId, attempt),
      session,
    );
    if (!purchase) {
      throw new ConflictException('Active fuel payment hold not found');
    }
    this.assertEntry(
      purchase,
      EntryType.PURCHASE,
      ownerAccountId,
      settlementAccountId,
      amountHalalas,
    );

    const result = await this.wallet.transfer(
      {
        type: EntryType.PURCHASE_REVERSAL,
        fromAccountId: settlementAccountId,
        toAccountId: ownerAccountId,
        amountHalalas,
        idempotencyKey,
        initiator: { kind: 'system' },
      },
      session,
    );
    this.assertEntry(
      result.entry,
      EntryType.PURCHASE_REVERSAL,
      settlementAccountId,
      ownerAccountId,
      amountHalalas,
    );
  }

  private validatePayment(
    ownerId: string,
    transactionId: string,
    amountHalalas: number,
    attempt: number,
  ): void {
    if (!Types.ObjectId.isValid(ownerId)) {
      throw new ConflictException('Invalid fuel payment owner id');
    }
    if (!transactionId.trim()) {
      throw new ConflictException('Fuel transaction id is required');
    }
    if (!Number.isSafeInteger(amountHalalas) || amountHalalas <= 0) {
      throw new ConflictException(
        'Fuel payment amount must be a positive safe integer',
      );
    }
    if (!Number.isSafeInteger(attempt) || attempt <= 0) {
      throw new ConflictException('Fuel payment attempt must be positive');
    }
  }

  private assertEntry(
    entry: LedgerEntryDocument,
    type: EntryType,
    debitAccountId: Types.ObjectId,
    creditAccountId: Types.ObjectId,
    amountHalalas: number,
  ): void {
    if (
      entry.type !== type ||
      entry.amountHalalas !== amountHalalas ||
      !entry.debitAccountId.equals(debitAccountId) ||
      !entry.creditAccountId.equals(creditAccountId)
    ) {
      throw new ConflictException(
        'Fuel payment ledger entry does not match the requested operation',
      );
    }
  }
}
