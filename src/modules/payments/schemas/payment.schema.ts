import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { PaymentStatus } from '../enums/payment-status.enum';

export const PAYMENT_PLATFORMS = ['ios', 'android'] as const;
export type PaymentPlatform = (typeof PAYMENT_PLATFORMS)[number];

/** Why a payment needs a person. */
export const PAYMENT_REVIEW_REASONS = [
  /** The provider reported it paid after it was marked failed. */
  'paid_after_failure',
  /** The money arrived, but the handler refused it or kept failing. */
  'handler_failed',
  /** The provider's answers disagree, such as paid and then failed. */
  'conflicting_status',
  /** A refund of a payment that was never credited was reversed. */
  'refund_reversed',
] as const;
export type PaymentReviewReason = (typeof PAYMENT_REVIEW_REASONS)[number];

export type PaymentDocument = HydratedDocument<Payment>;

/** Where a store transaction ran: with real money, or in a test sandbox. */
export const STORE_ENVIRONMENTS = ['Production', 'Sandbox'] as const;
export type StoreEnvironment = (typeof STORE_ENVIRONMENTS)[number];

/**
 * A refund: made by hand in the provider's dashboard and recorded by an
 * admin, or reported by the store, such as an Apple refund.
 */
@Schema({ _id: false })
export class PaymentRefund {
  @Prop({ type: Number, required: true, min: 1 })
  amountHalalas: number;

  /** The refund's reference at the provider. Recorded once. */
  @Prop({ type: String, required: true })
  providerReference: string;

  @Prop({ type: String, required: true })
  reason: string;

  @Prop({ type: Date, required: true })
  recordedAt: Date;

  /**
   * When the provider reversed the refund, such as Apple after a dispute.
   * A reversed refund no longer counts toward the amount refunded.
   */
  @Prop({ type: Date })
  reversedAt?: Date;
}
const PaymentRefundSchema = SchemaFactory.createForClass(PaymentRefund);

/**
 * One record per payment, whatever it buys and whichever provider takes it.
 * The app sees `_id`; the provider sees `orderId`.
 */
@Schema({ collection: 'payments', timestamps: true })
export class Payment {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  /** The handler that receives the money, such as 'wallet_top_up'. */
  @Prop({ type: String, required: true })
  purpose: string;

  /** What is bought, such as a product ID. Empty for a wallet top-up. */
  @Prop({ type: String })
  referenceId?: string;

  @Prop({ type: Number, required: true, min: 1 })
  amountHalalas: number;

  @Prop({ type: String, required: true })
  provider: string;

  @Prop({ type: String, enum: PAYMENT_PLATFORMS })
  platform?: PaymentPlatform;

  @Prop({
    type: String,
    enum: PaymentStatus,
    required: true,
    default: PaymentStatus.INITIATING,
  })
  status: PaymentStatus;

  @Prop({ type: String, required: true })
  idempotencyKey: string;

  @Prop({ type: String, required: true, unique: true })
  orderId: string;

  @Prop({ type: String })
  redirectUrl?: string;

  @Prop({ type: String })
  providerTransactionId?: string;

  @Prop({ type: String })
  providerStatus?: string;

  @Prop({ type: String })
  failureReason?: string;

  @Prop({ type: Date })
  completedAt?: Date;

  /**
   * The email given to the provider. EdfaPay signs its card callbacks with
   * it. No API answer includes it.
   */
  @Prop({ type: String })
  payerEmail?: string;

  /**
   * Provider payment ids named by callbacks that could not be verified. The
   * recovery job asks the provider about each; none is trusted on its own.
   */
  @Prop({ type: [String], default: undefined })
  gatewayIdHints?: string[];

  /** When the provider first reported the money, even if crediting failed. */
  @Prop({ type: Date })
  paidAt?: Date;

  /** Failed attempts to credit the money; the job retries until the limit. */
  @Prop({ type: Number })
  creditAttempts?: number;

  @Prop({ type: String })
  lastCreditError?: string;

  @Prop({ type: String, enum: PAYMENT_REVIEW_REASONS })
  reviewReason?: PaymentReviewReason;

  /** What a person reviewing the payment should know. */
  @Prop({ type: String })
  reviewNote?: string;

  @Prop({ type: Date })
  reviewSince?: Date;

  /** Status requests the recovery job made. */
  @Prop({ type: Number })
  statusChecks?: number;

  /** When the recovery job may look at the payment again. */
  @Prop({ type: Date })
  nextCheckAt?: Date;

  /** When the payment was reported as stuck. It is reported once. */
  @Prop({ type: Date })
  stuckAlertedAt?: Date;

  @Prop({ type: [PaymentRefundSchema], default: [] })
  refunds: PaymentRefund[];

  /** Set when an admin completed the payment after checking the provider. */
  @Prop({ type: Date })
  completedByHandAt?: Date;

  /** The store product the app buys, such as an Apple product ID. */
  @Prop({ type: String })
  storeProductId?: string;

  /**
   * The user's account token at the store, such as Apple's
   * `appAccountToken`. Every store purchase carries it, so it names its user.
   */
  @Prop({ type: String })
  storeAccountToken?: string;

  /** The store environment of the transaction: real money, or a sandbox. */
  @Prop({ type: String, enum: STORE_ENVIRONMENTS })
  storeEnvironment?: StoreEnvironment;

  /**
   * What the store charged, in thousandths of `storeCurrency`, as its
   * transaction says. The store sets its own price, so it may differ from
   * `amountHalalas`, the package price.
   */
  @Prop({ type: Number })
  storePriceMilli?: number;

  /** ISO 4217, such as SAR. */
  @Prop({ type: String })
  storeCurrency?: string;

  @Prop({ type: String })
  resolutionNote?: string;

  createdAt?: Date;
  updatedAt?: Date;
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);

PaymentSchema.index({ user: 1, idempotencyKey: 1 }, { unique: true });
// The recovery job and the admin list read payments by status and age.
PaymentSchema.index({ status: 1, createdAt: 1 });
// One Apple transaction adds minutes once, whether it comes from the app, a
// retry or a notification.
PaymentSchema.index(
  { providerTransactionId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      provider: 'apple',
      providerTransactionId: { $type: 'string' },
    },
  },
);
