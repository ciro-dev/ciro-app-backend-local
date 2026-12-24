import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { SystemAccountCode } from '../wallet/schemas/ledger-account.schema';
import { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import { PaymentProviderSelector } from './payment-provider';
import { PaymentsRepository } from './payments.repository';
import type { PaymentDocument } from './schemas/payment.schema';

export interface RefundInput {
  amountHalalas: number;
  providerReference: string;
  reason: string;
}

/** Most payments one list answers with. */
const MAX_LIST = 200;

/** Payments that were never credited: a refund of one moves no money here. */
const NOT_CREDITED_STATUSES = [
  PaymentStatus.INITIATING,
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
  PaymentStatus.NEEDS_REVIEW,
];

/** Payments an admin may complete after checking the provider. */
const COMPLETABLE_STATUSES = NOT_CREDITED_STATUSES;

function refundedHalalas(payment: PaymentDocument): number {
  return (payment.refunds ?? []).reduce(
    (sum, refund) => sum + refund.amountHalalas,
    0,
  );
}

function hasRefund(
  payment: PaymentDocument,
  providerReference: string,
): boolean {
  return (payment.refunds ?? []).some(
    (refund) => refund.providerReference === providerReference,
  );
}

function changedMeanwhile(): ConflictException {
  return new ConflictException('The payment changed meanwhile; try again');
}

/**
 * What an admin does with a payment, through /admin/payments. Refunds are
 * made by hand in the provider's dashboard and recorded here.
 */
@Injectable()
export class PaymentsAdminService {
  constructor(
    private readonly payments: PaymentsRepository,
    private readonly handlers: PaymentHandlerRegistry,
    private readonly wallet: WalletService,
    private readonly providers: PaymentProviderSelector,
  ) {}

  list(
    status: PaymentStatus | undefined,
    limit: number,
  ): Promise<PaymentDocument[]> {
    return this.payments.listByStatus(
      status,
      Math.min(Math.max(limit, 1), MAX_LIST),
    );
  }

  /**
   * Records a refund once per provider reference. A payment that was never
   * credited is refunded in full only, and nothing is taken back. A
   * completed one takes the amount back through its handler, in the same
   * transaction.
   */
  async recordRefund(
    paymentId: string,
    refund: RefundInput,
  ): Promise<PaymentDocument> {
    const payment = await this.get(paymentId);
    if (hasRefund(payment, refund.providerReference)) return payment;
    if (payment.status === PaymentStatus.REFUNDED) {
      throw new ConflictException('The payment is already refunded in full');
    }
    if (
      refundedHalalas(payment) + refund.amountHalalas >
      payment.amountHalalas
    ) {
      throw new ConflictException(
        'The refunds would exceed the payment amount',
      );
    }
    const entry = { ...refund, recordedAt: new Date() };

    if (payment.status !== PaymentStatus.COMPLETED) {
      if (refund.amountHalalas !== payment.amountHalalas) {
        throw new ConflictException(
          'A payment that was not completed is refunded in full only',
        );
      }
      const updated = await this.payments.addRefund(
        payment._id,
        entry,
        NOT_CREDITED_STATUSES,
        true,
      );
      return updated ?? this.afterRace(paymentId, refund.providerReference);
    }

    const handler = this.handlers.get(payment.purpose);
    if (!handler?.onRefunded) {
      throw new ConflictException(
        `A refund of a completed "${payment.purpose}" payment cannot be recorded`,
      );
    }
    const onRefunded = handler.onRefunded.bind(handler);
    const fundsAccountId = await this.fundsAccount(payment);
    return this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findById(paymentId, session);
      if (
        !current ||
        current.status !== PaymentStatus.COMPLETED ||
        hasRefund(current, refund.providerReference)
      ) {
        throw changedMeanwhile();
      }
      const total = refundedHalalas(current) + refund.amountHalalas;
      if (total > current.amountHalalas) {
        throw new ConflictException(
          'The refunds would exceed the payment amount',
        );
      }
      await onRefunded(
        current,
        refund.amountHalalas,
        refund.providerReference,
        session,
        fundsAccountId,
      );
      const updated = await this.payments.addRefund(
        current._id,
        entry,
        [PaymentStatus.COMPLETED],
        total === current.amountHalalas,
        session,
      );
      if (!updated) throw changedMeanwhile();
      return updated;
    });
  }

  /**
   * Completes a payment after an admin checked the provider's dashboard:
   * the handler credits it and the payment completes, in one transaction.
   * If the handler fails, nothing changes.
   */
  async complete(paymentId: string, note: string): Promise<PaymentDocument> {
    const payment = await this.get(paymentId);
    if (!COMPLETABLE_STATUSES.includes(payment.status)) {
      throw new ConflictException(`The payment is already ${payment.status}`);
    }
    const handler = this.handlers.get(payment.purpose);
    if (!handler) {
      throw new ConflictException(
        `No payment handler is registered for "${payment.purpose}"`,
      );
    }
    try {
      const fundsAccountId = await this.fundsAccount(payment);
      return await this.wallet.runInTransaction(async (session) => {
        const current = await this.payments.findById(paymentId, session);
        if (!current || !COMPLETABLE_STATUSES.includes(current.status)) {
          throw changedMeanwhile();
        }
        await handler.onPaid(current, session, fundsAccountId);
        const completed = await this.payments.completeByHand(
          current._id,
          note,
          COMPLETABLE_STATUSES,
          new Date(),
          session,
        );
        if (!completed) throw changedMeanwhile();
        return completed;
      });
    } catch (error) {
      if (error instanceof PaymentHandlerRefusal) {
        throw new ConflictException({
          message: error.message,
          error: error.code,
        });
      }
      if (error instanceof HttpException) throw error;
      throw new ConflictException({
        message: `The payment could not be credited: ${(error as Error).message}`,
        error: 'HANDLER_FAILED',
      });
    }
  }

  /**
   * The ledger account of the payment's provider. Found before the
   * transaction: a system account created inside one would be invisible to
   * it. 409 when this server has no such provider.
   */
  private async fundsAccount(payment: PaymentDocument) {
    let code: SystemAccountCode;
    try {
      code = this.providers.ledgerAccountOf(payment);
    } catch (error) {
      if (!(error instanceof PaymentHandlerRefusal)) throw error;
      throw new ConflictException({
        message: error.message,
        error: error.code,
      });
    }
    return this.wallet.getSystemAccount(code);
  }

  private async get(paymentId: string): Promise<PaymentDocument> {
    const payment = await this.payments.findById(paymentId);
    if (!payment) throw new NotFoundException('Payment not found');
    return payment;
  }

  /** The conditional write missed: the same refund may have just landed. */
  private async afterRace(
    paymentId: string,
    providerReference: string,
  ): Promise<PaymentDocument> {
    const current = await this.get(paymentId);
    if (hasRefund(current, providerReference)) return current;
    throw changedMeanwhile();
  }
}
