import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { User } from '../../users/schemas/user.schema';

/**
 * One deleted account. It exists so the cleanup can finish after a crash, and
 * holds the few personal values the cleanup still needs. They are erased when
 * it is done.
 */
@Schema({ collection: 'account_deletions', timestamps: true })
export class AccountDeletion {
  @Prop({
    type: MongooseSchema.Types.ObjectId,
    ref: User.name,
    required: true,
  })
  user: Types.ObjectId;

  /** The number the account had: chat groups and system messages hold it. */
  @Prop({ type: String })
  phoneNumber?: string;

  /** The path of the avatar file to delete. */
  @Prop({ type: String })
  avatarUrl?: string;

  @Prop({ type: Date, required: true })
  deletedAt: Date;

  /** Cleanup steps that succeeded. A later run skips them. */
  @Prop({ type: [String], default: [] })
  doneSteps: string[];

  /** Why the last run did not finish. */
  @Prop({ type: String })
  lastError?: string;

  /** When staff were last told that the cleanup does not finish. */
  @Prop({ type: Date })
  alertedAt?: Date;

  /** Set when every step is done. */
  @Prop({ type: Date, default: null })
  cleanedAt: Date | null;
}

export type AccountDeletionDocument = HydratedDocument<AccountDeletion>;
export const AccountDeletionSchema =
  SchemaFactory.createForClass(AccountDeletion);

AccountDeletionSchema.index({ user: 1 }, { unique: true });
AccountDeletionSchema.index({ cleanedAt: 1, deletedAt: 1 });
