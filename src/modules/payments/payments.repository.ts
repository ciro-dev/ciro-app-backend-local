import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import {
  OPEN_PAYMENT_STATUSES,
  PaymentStatus,
} from './enums/payment-status.enum';
import {
  Payment,
  PaymentDocument,
  PaymentPlatform,
  PaymentRefund,
  PaymentReviewReason,
} from './schemas/payment.schema';

export interface NewPayment {
  id: string;
  userId: string;
  purpose: string;
  referenceId?: string;
  amountHalalas: number;
  provider: string;
  platform?: PaymentPlatform;
  idempotencyKey: string;
  orderId: string;
  payerEmail?: string;
}

export interface CreditFailure {
  error: string;
  providerStatus: string;
  providerTransactionId?: string;
  at: Date;
}

export interface ReviewChange {
  reason: PaymentReviewReason;
  note: string;
  at: Date;
  providerStatus?: string;
  providerTransactionId?: string;
  /** When the provider reported the money, if it did. */
  paidAt?: Date;
}

/** Hints beyond this many are dropped, oldest first. */
const MAX_GATEWAY_ID_HINTS = 5;

const AFTER = { returnDocument: 'after', runValidators: true } as const;

/** Only fields that have a value, for `$set`. */
function defined(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

@Injectable()
export class PaymentsRepository {
  constructor(
    @InjectModel(Payment.name)
    private readonly model: Model<PaymentDocument>,
  ) {}

  /**
   * Creates the payment. A repeated idempotency key returns the user's
   * earlier payment instead, with `created: false`.
   */
  async create(
    input: NewPayment,
  ): Promise<{ payment: PaymentDocument; created: boolean }> {
    try {
      const [payment] = await this.model.create([
        {
          _id: input.id,
          user: input.userId,
          purpose: input.purpose,
          referenceId: input.referenceId,
          amountHalalas: input.amountHalalas,
          provider: input.provider,
          platform: input.platform,
          idempotencyKey: input.idempotencyKey,
          orderId: input.orderId,
          payerEmail: input.payerEmail,
          status: PaymentStatus.INITIATING,
        },
      ]);
      return { payment, created: true };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const payment = await this.model
        .findOne({ user: input.userId, idempotencyKey: input.idempotencyKey })
        .exec();
      if (!payment) throw error;
      return { payment, created: false };
    }
  }

  findById(
    id: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findById(id)
      .session(session ?? null)
      .exec();
  }

  findForUser(
    id: string,
    userId: string,
    purpose?: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne(
        purpose === undefined
          ? { _id: id, user: userId }
          : { _id: id, user: userId, purpose },
      )
      .exec();
  }

  findByOrderId(
    orderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne({ orderId })
      .session(session ?? null)
      .exec();
  }

  markPending(
    id: string,
    redirectUrl: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.PENDING, redirectUrl } },
        AFTER,
      )
      .exec();
  }

  /** Adds the checkout page when a webhook changed the status first. */
  attachRedirectUrl(
    id: string,
    redirectUrl: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, redirectUrl: { $exists: false } },
        { $set: { redirectUrl } },
        AFTER,
      )
      .exec();
  }

  /** The provider refused to start the payment. No money can arrive. */
  async markInitiationFailed(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.FAILED, failureReason: reason } },
      )
      .exec();
  }

  /** The provider's answer is unknown. A webhook may still bring the money. */
  async markInitiationUncertain(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.PENDING, failureReason: reason } },
      )
      .exec();
  }

  updateIntermediate(
    id: string,
    providerStatus: string,
    providerTransactionId: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES } },
        { $set: { providerStatus, providerTransactionId } },
        AFTER,
      )
      .exec();
  }

  /** Only a payment with no word of money can simply fail. */
  markFailed(
    id: string,
    providerStatus: string,
    providerTransactionId?: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES }, paidAt: null },
        {
          $set: defined({
            status: PaymentStatus.FAILED,
            providerStatus,
            providerTransactionId,
          }),
          $unset: { nextCheckAt: 1 },
        },
        AFTER,
      )
      .exec();
  }

  markCompleted(
    id: string,
    providerStatus: string,
    providerTransactionId: string | undefined,
    session: ClientSession,
  ): Promise<PaymentDocument | null> {
    const now = new Date();
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES } },
        {
          $set: defined({
            status: PaymentStatus.COMPLETED,
            providerStatus,
            providerTransactionId,
            completedAt: now,
          }),
          $min: { paidAt: now },
          $unset: { nextCheckAt: 1 },
        },
        { ...AFTER, session },
      )
      .exec();
  }

  /**
   * Crediting a paid payment failed. Saves the error and the time the money
   * was first reported, and makes the payment due for the recovery job.
   */
  recordCreditFailure(
    id: string,
    failure: CreditFailure,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES } },
        {
          $inc: { creditAttempts: 1 },
          $set: defined({
            lastCreditError: failure.error,
            providerStatus: failure.providerStatus,
            providerTransactionId: failure.providerTransactionId,
            nextCheckAt: failure.at,
          }),
          $min: { paidAt: failure.at },
        },
        AFTER,
      )
      .exec();
  }

  /** Null when the payment is no longer in one of `fromStatuses`. */
  markNeedsReview(
    id: string,
    fromStatuses: PaymentStatus[],
    change: ReviewChange,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: fromStatuses } },
        {
          $set: defined({
            status: PaymentStatus.NEEDS_REVIEW,
            reviewReason: change.reason,
            reviewNote: change.note,
            reviewSince: change.at,
            providerStatus: change.providerStatus,
            providerTransactionId: change.providerTransactionId,
          }),
          ...(change.paidAt ? { $min: { paidAt: change.paidAt } } : {}),
          $unset: { nextCheckAt: 1 },
        },
        AFTER,
      )
      .exec();
  }

  /**
   * Keeps an EdfaPay payment id that a callback named but that could not be
   * verified, and makes the payment due for the recovery job.
   */
  async addGatewayIdHint(
    id: string,
    gatewayId: string,
    at: Date,
  ): Promise<void> {
    const reachable = {
      _id: id,
      status: { $in: [...OPEN_PAYMENT_STATUSES, PaymentStatus.FAILED] },
    };
    const added = await this.model
      .updateOne(
        { ...reachable, gatewayIdHints: { $ne: gatewayId } },
        {
          $push: {
            gatewayIdHints: {
              $each: [gatewayId],
              $slice: -MAX_GATEWAY_ID_HINTS,
            },
          },
          $set: { nextCheckAt: at },
        },
      )
      .exec();
    if (added.matchedCount === 0) {
      await this.model
        .updateOne(reachable, { $set: { nextCheckAt: at } })
        .exec();
    }
  }

  /**
   * Payments the recovery job should look at: open ones that are old enough
   * or due again, and failed ones that a new hint made due. Oldest first.
   */
  findDue(
    now: Date,
    startedBefore: Date,
    limit: number,
  ): Promise<PaymentDocument[]> {
    return this.model
      .find({
        $or: [
          {
            status: {
              $in: [...OPEN_PAYMENT_STATUSES, PaymentStatus.FAILED],
            },
            nextCheckAt: { $lte: now },
          },
          {
            status: { $in: OPEN_PAYMENT_STATUSES },
            nextCheckAt: null,
            createdAt: { $lte: startedBefore },
          },
        ],
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .exec();
  }

  /** Counts a status check and sets the next one. False when it closed. */
  async scheduleNextCheck(id: string, nextCheckAt: Date): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES } },
        { $inc: { statusChecks: 1 }, $set: { nextCheckAt } },
      )
      .exec();
    return result.matchedCount === 1;
  }

  async clearNextCheck(id: string): Promise<void> {
    await this.model
      .updateOne({ _id: id }, { $unset: { nextCheckAt: 1 } })
      .exec();
  }

  /** Open payments started before `startedBefore` that were not reported yet. */
  findStuck(startedBefore: Date, limit: number): Promise<PaymentDocument[]> {
    return this.model
      .find({
        status: { $in: OPEN_PAYMENT_STATUSES },
        createdAt: { $lte: startedBefore },
        stuckAlertedAt: null,
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .exec();
  }

  /** True only for the call that marked it, so each payment is reported once. */
  async markStuckAlerted(id: string, at: Date): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: id, stuckAlertedAt: null },
        { $set: { stuckAlertedAt: at } },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  /**
   * Open payments started before `startedBefore`, with no word of money,
   * that were already reported as stuck.
   */
  findExpirable(
    startedBefore: Date,
    limit: number,
  ): Promise<PaymentDocument[]> {
    return this.model
      .find({
        status: { $in: OPEN_PAYMENT_STATUSES },
        createdAt: { $lte: startedBefore },
        paidAt: null,
        stuckAlertedAt: { $ne: null },
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .exec();
  }

  async expire(id: string, reason: string): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: id, status: { $in: OPEN_PAYMENT_STATUSES }, paidAt: null },
        {
          $set: { status: PaymentStatus.FAILED, failureReason: reason },
          $unset: { nextCheckAt: 1 },
        },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  /** Newest first. */
  listByStatus(
    status: PaymentStatus | undefined,
    limit: number,
  ): Promise<PaymentDocument[]> {
    return this.model
      .find(status ? { status } : {})
      .sort({ createdAt: -1 })
      .limit(limit)
      .exec();
  }

  /**
   * Records a refund once per provider reference. `refunded` also marks the
   * payment refunded in full. Null when the payment changed.
   */
  addRefund(
    id: string,
    refund: PaymentRefund,
    fromStatuses: PaymentStatus[],
    refunded: boolean,
    session?: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: { $in: fromStatuses },
          'refunds.providerReference': { $ne: refund.providerReference },
        },
        {
          $push: { refunds: refund },
          ...(refunded
            ? {
                $set: { status: PaymentStatus.REFUNDED },
                $unset: { nextCheckAt: 1 },
              }
            : {}),
        },
        { ...AFTER, session },
      )
      .exec();
  }

  /** An admin completed the payment after checking the provider. */
  completeByHand(
    id: string,
    note: string,
    fromStatuses: PaymentStatus[],
    at: Date,
    session: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: fromStatuses } },
        {
          $set: {
            status: PaymentStatus.COMPLETED,
            completedAt: at,
            completedByHandAt: at,
            resolutionNote: note,
          },
          $unset: { nextCheckAt: 1 },
        },
        { ...AFTER, session },
      )
      .exec();
  }
}
