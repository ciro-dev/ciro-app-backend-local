import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { PushService } from '../../notifications/push.service';
import { PaymentsService } from '../../payments/payments.service';
import { isDuplicateKeyError } from '../../wallet/ledger.errors';
import type { LedgerAccountDocument } from '../../wallet/schemas/ledger-account.schema';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { TransferInput, WalletService } from '../../wallet/wallet.service';
import {
  WalletRefundLine,
  WalletRefundRequestDocument,
  WalletRefundStatus,
} from './schemas/wallet-refund-request.schema';
import { WALLET_TOP_UP_PURPOSE } from './wallet-refund.constants';
import { splitRefund } from './wallet-refund-split';
import {
  PUSH_WALLET_REFUND_COMPLETED,
  walletRefundCompleted,
} from './wallet-refund.templates';
import { WalletRefundsRepository } from './wallet-refunds.repository';

export interface BankTransferInput {
  lineId: string;
  amountHalalas: number;
  reference: string;
  note?: string;
}

/** Most requests one admin list answers with. */
const MAX_LIST = 200;

const remainingOf = (line: WalletRefundLine): number =>
  line.amountHalalas - line.settledHalalas;

/** What was paid back so far, over all lines. */
export function settledHalalas(request: WalletRefundRequestDocument): number {
  return request.lines.reduce((sum, line) => sum + line.settledHalalas, 0);
}

/**
 * Pays a user's whole wallet balance back, before they delete their account.
 * A request moves the balance to wallet_refund_holding, where it cannot be
 * spent. People then refund the top-ups in the payment provider's dashboard,
 * or make a bank transfer, and record each one. The request completes when
 * all of the held money is paid back.
 */
@Injectable()
export class WalletRefundsService {
  constructor(
    private readonly requests: WalletRefundsRepository,
    private readonly wallet: WalletService,
    private readonly payments: PaymentsService,
    private readonly alerts: OpsAlertService,
    private readonly push: PushService,
  ) {}

  async balanceHalalas(userId: string): Promise<number> {
    const account = await this.wallet.findUserWallet(userId);
    return account?.balanceHalalas ?? 0;
  }

  /** Whether money of the user is held for a refund that is not complete. */
  async hasOpenRequest(
    userId: string,
    session?: ClientSession,
  ): Promise<boolean> {
    return (await this.requests.findOpen(userId, session)) !== null;
  }

  /** The user's newest request, whatever its status. */
  latest(userId: string): Promise<WalletRefundRequestDocument | null> {
    return this.requests.findLatest(userId);
  }

  /**
   * Requests a refund of the whole balance. A repeat answers with the open
   * request. 409 `WALLET_EMPTY` when there is nothing to refund.
   */
  async request(userId: string): Promise<WalletRefundRequestDocument> {
    const holdingId = await this.holdingAccount();
    const id = new Types.ObjectId();
    let outcome: { request: WalletRefundRequestDocument; created: boolean };
    try {
      outcome = await this.wallet.runInTransaction(async (session) => {
        const open = await this.requests.findOpen(userId, session);
        if (open) return { request: open, created: false };

        const account = await this.wallet.findUserWallet(userId, session);
        const amountHalalas = account?.balanceHalalas ?? 0;
        if (!account || amountHalalas <= 0) {
          throw new ConflictException({
            error: 'WALLET_EMPTY',
            message: 'The wallet is empty: there is nothing to refund',
          });
        }
        const topUps = await this.payments.completedPayments(
          userId,
          WALLET_TOP_UP_PURPOSE,
          session,
        );
        const request = await this.requests.create(
          {
            id,
            userId,
            amountHalalas,
            lines: splitRefund(amountHalalas, topUps),
          },
          session,
        );
        await this.moveOwnMoney(
          account,
          {
            type: EntryType.WALLET_REFUND_HOLD,
            fromAccountId: account._id,
            toAccountId: holdingId,
            amountHalalas,
            idempotencyKey: `wallet-refund-hold:${id.toString()}`,
            initiator: { kind: 'system' },
          },
          session,
        );
        return { request, created: true };
      });
    } catch (error) {
      // Another request of the same user was saved first.
      if (!isDuplicateKeyError(error, 'user')) throw error;
      const open = await this.requests.findOpen(userId);
      if (!open) throw error;
      return open;
    }

    if (outcome.created) {
      void this.alerts.alert(
        'WALLET_REFUND_REQUESTED',
        'A user asked for their wallet balance back. Start it with POST /admin/wallet-refunds/:id/start, then refund each line.',
        {
          requestId: id.toString(),
          amountHalalas: outcome.request.amountHalalas,
          lines: outcome.request.lines.length,
        },
      );
    }
    return outcome.request;
  }

  /**
   * Cancels the open request and returns the money to the wallet. 409
   * `REFUND_ALREADY_STARTED` once staff work on it: a card refund may
   * already be made.
   */
  async cancel(userId: string): Promise<WalletRefundRequestDocument> {
    const holdingId = await this.holdingAccount();
    return this.wallet.runInTransaction(async (session) => {
      const open = await this.requests.findOpen(userId, session);
      if (!open) throw refundNotFound();
      const cancelled = await this.requests.markCancelled(
        open._id,
        new Date(),
        session,
      );
      if (!cancelled) {
        throw new ConflictException({
          error: 'REFUND_ALREADY_STARTED',
          message: 'The refund has already started and cannot be cancelled',
        });
      }
      const account = await this.wallet.getOrCreateUserWallet(userId, session);
      await this.moveOwnMoney(
        account,
        {
          type: EntryType.WALLET_REFUND_RELEASE,
          fromAccountId: holdingId,
          toAccountId: account._id,
          amountHalalas: cancelled.amountHalalas,
          idempotencyKey: `wallet-refund-release:${cancelled._id.toString()}`,
          initiator: { kind: 'system' },
        },
        session,
      );
      return cancelled;
    });
  }

  // ── Staff ──────────────────────────────────────────────────────────────

  list(
    status: WalletRefundStatus | undefined,
    limit: number,
  ): Promise<WalletRefundRequestDocument[]> {
    return this.requests.list(status, Math.min(Math.max(limit, 1), MAX_LIST));
  }

  /**
   * Staff begin to refund, so the user can no longer cancel. A repeat
   * changes nothing.
   */
  async start(requestId: string): Promise<WalletRefundRequestDocument> {
    const started = await this.requests.markStarted(requestId, new Date());
    if (started) return started;
    const request = await this.requests.findById(requestId);
    if (!request) throw refundNotFound();
    if (request.status === WalletRefundStatus.PROCESSING) return request;
    throw refundClosed(request);
  }

  /**
   * Records a bank transfer an admin made for a line: one that no top-up
   * covers, or a card refund the provider refused. The same reference on the
   * same line is recorded once.
   */
  async recordBankTransfer(
    requestId: string,
    transfer: BankTransferInput,
  ): Promise<WalletRefundRequestDocument> {
    const holdingId = await this.holdingAccount();
    const bankId = await this.wallet.getSystemAccount('bank_payouts');
    const request = await this.wallet.runInTransaction(async (session) => {
      const current = await this.requests.findById(requestId, session);
      if (!current) throw refundNotFound();
      const line = current.lines.find(
        (l) => l._id.toString() === transfer.lineId,
      );
      if (!line) {
        throw new NotFoundException({
          error: 'REFUND_LINE_NOT_FOUND',
          message: 'The refund request has no such line',
        });
      }
      if (line.bankTransfers.some((t) => t.reference === transfer.reference)) {
        return current;
      }
      if (!current.open) throw refundClosed(current);

      line.bankTransfers.push({
        reference: transfer.reference,
        amountHalalas: transfer.amountHalalas,
        note: transfer.note,
        recordedAt: new Date(),
      });
      await this.settle(current, line, transfer.amountHalalas, session);
      await this.wallet.transfer(
        {
          type: EntryType.WALLET_BANK_REFUND,
          fromAccountId: holdingId,
          toAccountId: bankId,
          amountHalalas: transfer.amountHalalas,
          idempotencyKey: `wallet-bank-refund:${requestId}:${transfer.lineId}:${transfer.reference}`,
          initiator: { kind: 'system' },
        },
        session,
      );
      return current;
    });
    await this.notifyCompleted({ id: request._id });
    return request;
  }

  /**
   * A refund of a top-up is being recorded. When an open request holds money
   * for that top-up, this settles its line and answers the account to take
   * the money from. Null otherwise: the money is still in the wallet.
   */
  async claimCardRefund(
    paymentId: string,
    amountHalalas: number,
    session: ClientSession,
  ): Promise<Types.ObjectId | null> {
    const request = await this.requests.findOpenForPayment(paymentId, session);
    const line = request?.lines.find(
      (l) => l.paymentId === paymentId && remainingOf(l) > 0,
    );
    if (!request || !line) return null;
    await this.settle(request, line, amountHalalas, session);
    // Safe inside the transaction: the account is older than the request.
    return this.holdingAccount();
  }

  /**
   * Tells the user, once, that their refund is complete. Does nothing while
   * it is not. Call it after the transaction that settled a line.
   */
  async notifyCompleted(
    filter: { id: Types.ObjectId } | { paymentId: string },
  ): Promise<void> {
    const request = await this.requests.claimNotification(filter, new Date());
    if (!request) return;
    const requestId = request._id.toString();
    await this.push.sendToUser((request.user as Types.ObjectId).toString(), {
      type: PUSH_WALLET_REFUND_COMPLETED,
      data: { requestId },
      render: walletRefundCompleted,
      threadId: `wallet-refund:${requestId}`,
      androidChannelId: 'fuel',
    });
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private holdingAccount(): Promise<Types.ObjectId> {
    return this.wallet.getSystemAccount('wallet_refund_holding');
  }

  /**
   * Adds a paid-back amount to a line. The money already left, so a smaller
   * amount is accepted and the line stays open for the rest, and a request
   * nobody started counts as started. Only more than the line is refused.
   */
  private async settle(
    request: WalletRefundRequestDocument,
    line: WalletRefundLine,
    amountHalalas: number,
    session: ClientSession,
  ): Promise<void> {
    if (amountHalalas > remainingOf(line)) {
      throw new ConflictException({
        error: 'REFUND_EXCEEDS_REQUEST',
        message: 'The amount is more than this line of the refund still owes',
        data: { remainingHalalas: remainingOf(line) },
      });
    }
    const now = new Date();
    line.settledHalalas += amountHalalas;
    if (request.status === WalletRefundStatus.PENDING) {
      request.status = WalletRefundStatus.PROCESSING;
      request.startedAt = now;
    }
    if (request.lines.every((l) => remainingOf(l) === 0)) {
      request.status = WalletRefundStatus.COMPLETED;
      request.open = false;
      request.completedAt = now;
    }
    await request.save({ session });
  }

  /**
   * Moves the user's own money. A linked child's own wallet is frozen
   * (FR-008) and the ledger posts nothing to or from a frozen account, so it
   * is opened for this one entry. The entry and both changes are in one
   * transaction.
   */
  private async moveOwnMoney(
    account: LedgerAccountDocument,
    input: TransferInput,
    session: ClientSession,
  ): Promise<void> {
    if (account.frozen) {
      await this.wallet.setFrozen(account._id, false, session);
    }
    await this.wallet.transfer(input, session);
    if (account.frozen) {
      await this.wallet.setFrozen(account._id, true, session);
    }
  }
}

function refundNotFound(): NotFoundException {
  return new NotFoundException({
    error: 'REFUND_NOT_FOUND',
    message: 'There is no such refund request',
  });
}

function refundClosed(request: WalletRefundRequestDocument): ConflictException {
  return new ConflictException({
    error: 'REFUND_CLOSED',
    message: `The refund request is already ${request.status}`,
  });
}
