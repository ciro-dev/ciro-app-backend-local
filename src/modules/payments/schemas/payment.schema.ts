import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { PaymentStatus } from '../enums/payment-status.enum';

export const PAYMENT_PLATFORMS = ['ios', 'android'] as const;
export type PaymentPlatform = (typeof PAYMENT_PLATFORMS)[number];

export type PaymentDocument = HydratedDocument<Payment>;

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
   * Provider payment ids named by callbacks that could not be verified, for
   * the status request. None is trusted on its own.
   */
  @Prop({ type: [String], default: undefined })
  gatewayIdHints?: string[];
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);

PaymentSchema.index({ user: 1, idempotencyKey: 1 }, { unique: true });
