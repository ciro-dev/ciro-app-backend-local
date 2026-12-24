import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/**
 * One random UUID per user, made by the server on the user's first store
 * payment (Payment task 7). The app passes it to the store when buying, and
 * the store signs it into the transaction as `appAccountToken`, so every
 * store purchase names its user.
 */
@Schema({
  collection: 'store_account_tokens',
  timestamps: { createdAt: true, updatedAt: false },
})
export class StoreAccountToken {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  /** Lowercase. Never changes. */
  @Prop({ type: String, required: true })
  token: string;

  createdAt?: Date;
}

export type StoreAccountTokenDocument = HydratedDocument<StoreAccountToken>;
export const StoreAccountTokenSchema =
  SchemaFactory.createForClass(StoreAccountToken);

StoreAccountTokenSchema.index({ userId: 1 }, { unique: true });
StoreAccountTokenSchema.index({ token: 1 }, { unique: true });
