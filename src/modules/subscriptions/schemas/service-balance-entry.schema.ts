import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  BALANCE_ENTRY_REASONS,
  type BalanceEntryReason,
} from '../subscription.types';

export const BALANCE_ENTRIES_IMMUTABLE_MESSAGE =
  'service_balance_entries are append-only; record a new entry instead';

/**
 * One change to a balance, and why (Payment task 5). `units` is signed: a
 * grant adds, usage takes. A subscription's entries add up to its
 * balance. Append-only, like the wallet ledger.
 */
@Schema({
  collection: 'service_balance_entries',
  timestamps: { createdAt: true, updatedAt: false },
})
export class ServiceBalanceEntry {
  /** One change per key: the same call made twice writes once. */
  @Prop({ type: String, required: true })
  idempotencyKey: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({ type: String, required: true })
  service: string;

  @Prop({ type: Types.ObjectId, ref: 'ServiceSubscription', required: true })
  subscriptionId: Types.ObjectId;

  @Prop({ type: String, required: true, enum: BALANCE_ENTRY_REASONS })
  reason: BalanceEntryReason;

  @Prop({
    type: Number,
    required: true,
    validate: {
      validator: (v: number) => Number.isSafeInteger(v) && v !== 0,
      message: 'units must be a whole number other than 0',
    },
  })
  units: number;

  @Prop({
    type: Number,
    required: true,
    validate: {
      validator: (v: number) => Number.isSafeInteger(v) && v >= 0,
      message: 'balanceAfterUnits must be a whole number, 0 or more',
    },
  })
  balanceAfterUnits: number;

  /** The payment that paid for a `purchase`. */
  @Prop({ type: Types.ObjectId, ref: 'Payment' })
  paymentId?: Types.ObjectId;

  createdAt?: Date;
}

export type ServiceBalanceEntryDocument = HydratedDocument<ServiceBalanceEntry>;
export const ServiceBalanceEntrySchema =
  SchemaFactory.createForClass(ServiceBalanceEntry);

ServiceBalanceEntrySchema.index({ idempotencyKey: 1 }, { unique: true });
ServiceBalanceEntrySchema.index({ userId: 1, service: 1, createdAt: -1 });

function rejectMutation(): never {
  throw new Error(BALANCE_ENTRIES_IMMUTABLE_MESSAGE);
}

for (const op of [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'replaceOne',
  'deleteOne',
  'deleteMany',
] as const) {
  ServiceBalanceEntrySchema.pre(
    op,
    { document: false, query: true },
    rejectMutation,
  );
}
ServiceBalanceEntrySchema.pre(
  'deleteOne',
  { document: true, query: false },
  rejectMutation,
);
ServiceBalanceEntrySchema.pre('save', function () {
  if (!this.isNew) rejectMutation();
});
