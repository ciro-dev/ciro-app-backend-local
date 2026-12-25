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
  StoreEnvironment,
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
  storeProductId?: string;
  storeAccountToken?: string;
}

/** A store's transaction, as it is saved on its payment. */
export interface StoreTransaction {
  transactionId: string;
  environment: StoreEnvironment;
  /** What the store charged, in thousandths of `currency`. */
  priceMilli?: number;
  currency?: string;
  providerStatus: string;
  /** When the transaction arrived: the payment's `paidAt`. */
  at: Date;
}

/** A store transaction that arrived without a payment record. */
export interface NewStorePurchase extends NewPayment {
  storeProductId: string;
  storeAccountToken: string;
  transaction: StoreTransaction;
}

/** How a reversed refund leaves its payment. */
export interface RefundReversal {
  providerReference: string;
  at: Date;
  fromStatuses: PaymentStatus[];
  toStatus: PaymentStatus.COMPLETED | PaymentStatus.NEEDS_REVIEW;
  /** For `needs_review`: why a person must look. */
  review?: { reason: PaymentReviewReason; note: string };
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

/** The payment fields a store transaction sets. */
function storeTransactionFields(
  transaction: StoreTransaction,
): Record<string, unknown> {
  return defined({
    providerTransactionId: transaction.transactionId,
    providerStatus: transaction.providerStatus,
    paidAt: transaction.at,
    storeEnvironment: transaction.environment,
    storePriceMilli: transaction.priceMilli,
    storeCurrency: transaction.currency,
  });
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
          storeProductId: input.storeProductId,
          storeAccountToken: input.storeAccountToken,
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

  /** The user's payment started with this idempotency key, if any. */
  findByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<PaymentDocument | null> {
    return this.model.findOne({ user: userId, idempotencyKey }).exec();
  }

  /** The payment that carries the store transaction, if any. */
  findByProviderTransaction(
    provider: string,
    transactionId: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne({ provider, providerTransactionId: transactionId })
      .exec();
  }

  /**
   * The user's open store payment for the product that has no transaction
   * yet: the one with `id` when given, otherwise the oldest.
   */
  findOpenStorePayment(
    userId: string,
    provider: string,
    storeProductId: string,
    id?: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne({
        ...(id === undefined ? {} : { _id: id }),
        user: userId,
        provider,
        storeProductId,
        status: { $in: OPEN_PAYMENT_STATUSES },
        paidAt: null,
        providerTransactionId: null,
      })
      .sort({ createdAt: 1, _id: 1 })
      .exec();
  }

  /**
   * Puts the store's transaction on an open payment that has none, and
   * records the money as reported. Null when the payment changed first: it
   * closed, expired or got another transaction. Throws a duplicate key
   * error when another payment already carries this transaction.
   */
  attachStoreTransaction(
    id: string,
    provider: string,
    transaction: StoreTransaction,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          provider,
          status: { $in: OPEN_PAYMENT_STATUSES },
          paidAt: null,
          providerTransactionId: null,
        },
        { $set: storeTransactionFields(transaction) },
        AFTER,
      )
      .exec();
  }

  /**
   * Creates a pending payment for a store transaction that arrived without
   * one. A transaction or key that is already saved returns that payment.
   */
  async createStorePurchase(input: NewStorePurchase): Promise<PaymentDocument> {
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
          storeProductId: input.storeProductId,
          storeAccountToken: input.storeAccountToken,
          status: PaymentStatus.PENDING,
          ...storeTransactionFields(input.transaction),
        },
      ]);
      return payment;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const existing =
        (await this.findByProviderTransaction(
          input.provider,
          input.transaction.transactionId,
        )) ??
        (await this.findByIdempotencyKey(input.userId, input.idempotencyKey));
      if (!existing) throw error;
      return existing;
    }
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

  /** A store payment waits for the app to buy the product. */
  markStorePending(id: string): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.PENDING } },
        AFTER,
      )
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

  /**
   * Open payments started before `startedBefore` that were not reported
   * yet. A payment of a quiet provider is left out until money is reported
   * for it.
   */
  findStuck(
    startedBefore: Date,
    limit: number,
    quietProviders: string[] = [],
  ): Promise<PaymentDocument[]> {
    return this.model
      .find({
        status: { $in: OPEN_PAYMENT_STATUSES },
        createdAt: { $lte: startedBefore },
        stuckAlertedAt: null,
        ...(quietProviders.length > 0
          ? { $nor: [{ provider: { $in: quietProviders }, paidAt: null }] }
          : {}),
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
   * that were already reported as stuck. A quiet provider's payments are
   * never reported, so they need no report.
   */
  findExpirable(
    startedBefore: Date,
    limit: number,
    quietProviders: string[] = [],
  ): Promise<PaymentDocument[]> {
    return this.model
      .find({
        status: { $in: OPEN_PAYMENT_STATUSES },
        createdAt: { $lte: startedBefore },
        paidAt: null,
        ...(quietProviders.length > 0
          ? {
              $or: [
                { stuckAlertedAt: { $ne: null } },
                { provider: { $in: quietProviders } },
              ],
            }
          : { stuckAlertedAt: { $ne: null } }),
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

  /** The user's completed payments of one purpose, newest first. */
  findCompletedForUser(
    userId: string,
    purpose: string,
    session?: ClientSession,
  ): Promise<PaymentDocument[]> {
    return this.model
      .find({ user: userId, purpose, status: PaymentStatus.COMPLETED })
      .sort({ createdAt: -1, _id: -1 })
      .session(session ?? null)
      .exec();
  }

  /**
   * Whether the user has money the provider reported that is neither
   * credited nor refunded. An open payment without such a report, like an
   * abandoned checkout, does not count.
   */
  async hasUnsettledMoney(userId: string): Promise<boolean> {
    const payment = await this.model
      .exists({
        user: userId,
        $or: [
          { status: PaymentStatus.NEEDS_REVIEW },
          { status: { $in: OPEN_PAYMENT_STATUSES }, paidAt: { $ne: null } },
        ],
      })
      .exec();
    return payment !== null;
  }

  async clearPayerEmails(userId: string): Promise<void> {
    await this.model
      .updateMany(
        { user: userId, payerEmail: { $exists: true } },
        { $unset: { payerEmail: 1 } },
      )
      .exec();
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

  /**
   * Marks the refund reversed and moves the payment to `toStatus`. Null
   * when the payment is in none of `fromStatuses`, or the refund is not
   * there or already reversed.
   */
  reverseRefund(
    id: string,
    reversal: RefundReversal,
    session?: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: { $in: reversal.fromStatuses },
          refunds: {
            $elemMatch: {
              providerReference: reversal.providerReference,
              reversedAt: null,
            },
          },
        },
        {
          $set: {
            'refunds.$[refund].reversedAt': reversal.at,
            status: reversal.toStatus,
            ...(reversal.review
              ? {
                  reviewReason: reversal.review.reason,
                  reviewNote: reversal.review.note,
                  reviewSince: reversal.at,
                }
              : {}),
          },
        },
        {
          ...AFTER,
          session,
          arrayFilters: [
            { 'refund.providerReference': reversal.providerReference },
          ],
        },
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
