import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Types } from 'mongoose';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import type { SystemAccountCode } from '../wallet/schemas/ledger-account.schema';
import { WalletService } from '../wallet/wallet.service';
import {
  NOT_CREDITED_STATUSES,
  PaymentStatus,
} from './enums/payment-status.enum';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import { PaymentProviderSelector } from './payment-provider';
import { PaymentsRepository } from './payments.repository';
import { paymentAlertDetails } from './payments.service';
import type { PaymentDocument, PaymentRefund } from './schemas/payment.schema';

export interface RefundInput {
  amountHalalas: number;
  providerReference: string;
  reason: string;
}

/** The payment changed during the change; trying again finds it settled. */
export class PaymentChangedMeanwhileError extends ConflictException {
  constructor() {
    super('The payment changed meanwhile; try again');
  }
}

/** What the refunds still in force took back. Reversed ones count for nothing. */
export function refundedHalalas(payment: PaymentDocument): number {
  return (payment.refunds ?? [])
    .filter((refund) => !refund.reversedAt)
    .reduce((sum, refund) => sum + refund.amountHalalas, 0);
}

function hasRefund(
  payment: PaymentDocument,
  providerReference: string,
): boolean {
  return (payment.refunds ?? []).some(
    (refund) => refund.providerReference === providerReference,
  );
}

/** The newest refund that is not reversed, if any. */
function latestRefundInForce(
  payment: PaymentDocument,
): PaymentRefund | undefined {
  return [...(payment.refunds ?? [])]
    .reverse()
    .find((refund) => !refund.reversedAt);
}

const REVERSED_BEFORE_CREDIT =
  'The provider reversed the refund of a payment that was never credited: the money is ours again, and nothing was given for it';

/**
 * Refunds of payments, and their reversals: recorded by an admin after a
 * refund in the provider's dashboard, or reported by a store such as Apple.
 * A payment that was credited takes back through its handler, in the same
 * transaction that records the refund.
 */
@Injectable()
export class PaymentRefundsService {
  private readonly logger = new Logger(PaymentRefundsService.name);

  constructor(
    private readonly payments: PaymentsRepository,
    private readonly handlers: PaymentHandlerRegistry,
    private readonly wallet: WalletService,
    private readonly providers: PaymentProviderSelector,
    private readonly alerts: OpsAlertService,
  ) {}

  /**
   * Records a refund once per provider reference. A payment that was never
   * credited is refunded in full only, and nothing is taken back. A
   * completed one takes the amount back through its handler, in the same
   * transaction.
   */
  async record(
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
    const refunded = await this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findById(paymentId, session);
      if (
        !current ||
        current.status !== PaymentStatus.COMPLETED ||
        hasRefund(current, refund.providerReference)
      ) {
        throw new PaymentChangedMeanwhileError();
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
      if (!updated) throw new PaymentChangedMeanwhileError();
      return updated;
    });
    try {
      await handler.afterRefunded?.(refunded);
    } catch (error) {
      this.logger.error(
        `The refund of payment ${paymentId} is recorded, but what follows it failed: ${(error as Error).message}`,
      );
    }
    return refunded;
  }

  /**
   * Reverses the newest refund that is still in force, when the provider
   * reversed it, such as Apple after a dispute. A payment that was credited
   * gets back what its handler took, and is completed again. One that was
   * never credited goes to review, with an alert. Null when no refund is in
   * force: a repeat finds the work done.
   */
  async reverseLatest(
    paymentId: string,
    at: Date,
  ): Promise<PaymentDocument | null> {
    const payment = await this.get(paymentId);
    const refund = latestRefundInForce(payment);
    if (!refund) return null;
    const providerReference = refund.providerReference;

    if (!payment.completedAt) {
      const reviewed = await this.payments.reverseRefund(payment._id, {
        providerReference,
        at,
        fromStatuses: [PaymentStatus.REFUNDED],
        toStatus: PaymentStatus.NEEDS_REVIEW,
        review: { reason: 'refund_reversed', note: REVERSED_BEFORE_CREDIT },
      });
      if (!reviewed) throw new PaymentChangedMeanwhileError();
      await this.alerts.alert(
        'PAYMENT_NEEDS_REVIEW',
        REVERSED_BEFORE_CREDIT,
        paymentAlertDetails(reviewed, { reason: 'refund_reversed' }),
      );
      return reviewed;
    }

    const handler = this.handlers.get(payment.purpose);
    if (!handler?.onRefundReversed) {
      throw new ConflictException(
        `A reversed refund of a "${payment.purpose}" payment cannot be recorded`,
      );
    }
    const onRefundReversed = handler.onRefundReversed.bind(handler);
    const fundsAccountId = await this.fundsAccount(payment);
    return this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findById(paymentId, session);
      if (
        !current ||
        latestRefundInForce(current)?.providerReference !== providerReference
      ) {
        throw new PaymentChangedMeanwhileError();
      }
      await onRefundReversed(
        current,
        providerReference,
        session,
        fundsAccountId,
      );
      const updated = await this.payments.reverseRefund(
        current._id,
        {
          providerReference,
          at,
          fromStatuses: [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED],
          toStatus: PaymentStatus.COMPLETED,
        },
        session,
      );
      if (!updated) throw new PaymentChangedMeanwhileError();
      return updated;
    });
  }

  /**
   * The ledger account the payment's money arrived in. Found before the
   * transaction: a system account created inside one would be invisible to
   * it. 409 when this server has no such provider.
   */
  async fundsAccount(payment: PaymentDocument): Promise<Types.ObjectId> {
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
    throw new PaymentChangedMeanwhileError();
  }
}
