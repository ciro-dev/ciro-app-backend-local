import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
} from '../subscription.types';

/**
 * One user's balance in one service (Payment task 5). Only
 * `SubscriptionsService` writes it, and every change to `balanceUnits` has
 * an entry in `service_balance_entries`.
 */
@Schema({ collection: 'service_subscriptions', timestamps: true })
export class ServiceSubscription {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({ type: String, required: true })
  service: string;

  @Prop({
    type: String,
    required: true,
    enum: SUBSCRIPTION_STATUSES,
    default: 'active',
  })
  status: SubscriptionStatus;

  @Prop({
    type: Number,
    required: true,
    default: 0,
    validate: {
      validator: (v: number) => Number.isSafeInteger(v) && v >= 0,
      message: 'balanceUnits must be a whole number, 0 or more',
    },
  })
  balanceUnits: number;

  /** One unit of the balance, from the service catalogue. */
  @Prop({ type: String, required: true })
  unit: string;

  /** When a monthly plan ends. Empty for packs, which never expire. */
  @Prop({ type: Date })
  expiresAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export type ServiceSubscriptionDocument = HydratedDocument<ServiceSubscription>;
export const ServiceSubscriptionSchema =
  SchemaFactory.createForClass(ServiceSubscription);

ServiceSubscriptionSchema.index({ userId: 1, service: 1 }, { unique: true });
