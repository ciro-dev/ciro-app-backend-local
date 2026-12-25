import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { User } from '../../../users/schemas/user.schema';

export enum WalletRefundStatus {
  /** Requested. The user can still cancel it. */
  PENDING = 'pending',
  /** Staff started to refund, so it can no longer be cancelled. */
  PROCESSING = 'processing',
  /** Every line is paid back. */
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

/**
 * How a line is paid back: to the card that paid a top-up, in the payment
 * provider's dashboard, or by bank transfer.
 */
export const WALLET_REFUND_LINE_KINDS = ['card', 'bank_transfer'] as const;
export type WalletRefundLineKind = (typeof WALLET_REFUND_LINE_KINDS)[number];

/** A bank transfer an admin made for a line. No bank details are kept. */
@Schema({ _id: false })
export class WalletRefundBankTransfer {
  /** The bank's reference. Recorded once per line. */
  @Prop({ type: String, required: true })
  reference: string;

  @Prop({ type: Number, required: true, min: 1 })
  amountHalalas: number;

  @Prop({ type: String })
  note?: string;

  @Prop({ type: Date, required: true })
  recordedAt: Date;
}
const WalletRefundBankTransferSchema = SchemaFactory.createForClass(
  WalletRefundBankTransfer,
);

@Schema()
export class WalletRefundLine {
  _id: Types.ObjectId;

  @Prop({ type: String, enum: WALLET_REFUND_LINE_KINDS, required: true })
  kind: WalletRefundLineKind;

  /** For a card line: the top-up to refund, and where staff find it. */
  @Prop({ type: String })
  paymentId?: string;

  @Prop({ type: String })
  orderId?: string;

  @Prop({ type: String })
  providerTransactionId?: string;

  @Prop({ type: Number, required: true, min: 1 })
  amountHalalas: number;

  /** What was paid back so far, by card refunds and bank transfers. */
  @Prop({ type: Number, required: true, default: 0, min: 0 })
  settledHalalas: number;

  @Prop({ type: [WalletRefundBankTransferSchema], default: [] })
  bankTransfers: WalletRefundBankTransfer[];
}
const WalletRefundLineSchema = SchemaFactory.createForClass(WalletRefundLine);

/**
 * A user's request to get their whole wallet balance back. The money waits
 * in the ledger account wallet_refund_holding until each line is paid back.
 */
@Schema({ collection: 'wallet_refund_requests', timestamps: true })
export class WalletRefundRequest {
  @Prop({
    type: MongooseSchema.Types.ObjectId,
    ref: User.name,
    required: true,
  })
  user: User | Types.ObjectId;

  @Prop({ type: Number, required: true, min: 1 })
  amountHalalas: number;

  @Prop({
    type: String,
    enum: WalletRefundStatus,
    required: true,
    default: WalletRefundStatus.PENDING,
  })
  status: WalletRefundStatus;

  /**
   * True while `pending` or `processing`. A field of its own because a
   * partial index cannot name two statuses on every MongoDB version.
   */
  @Prop({ type: Boolean, required: true, default: true })
  open: boolean;

  @Prop({ type: [WalletRefundLineSchema], required: true })
  lines: WalletRefundLine[];

  @Prop({ type: Date })
  startedAt?: Date;

  @Prop({ type: Date })
  completedAt?: Date;

  @Prop({ type: Date })
  cancelledAt?: Date;

  /** When the user was told it is complete. They are told once. */
  @Prop({ type: Date })
  notifiedAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

export type WalletRefundRequestDocument = HydratedDocument<WalletRefundRequest>;
export const WalletRefundRequestSchema =
  SchemaFactory.createForClass(WalletRefundRequest);

// One open request per user.
WalletRefundRequestSchema.index(
  { user: 1 },
  { unique: true, partialFilterExpression: { open: true } },
);
WalletRefundRequestSchema.index({ user: 1, createdAt: -1 });
WalletRefundRequestSchema.index({ status: 1, createdAt: 1 });
WalletRefundRequestSchema.index({ 'lines.paymentId': 1 });
