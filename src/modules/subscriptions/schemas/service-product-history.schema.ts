import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  PRODUCT_TYPES,
  type ProductSnapshot,
  type ProductType,
} from '../subscription.types';
import { appendOnly } from './append-only';

export const PRODUCT_HISTORY_IMMUTABLE_MESSAGE =
  'service_product_history is append-only; record a new entry instead';

/** A product's fields at one version. */
@Schema({ _id: false })
export class ServiceProductSnapshot implements ProductSnapshot {
  @Prop({ type: String, required: true })
  name: string;

  @Prop({ type: String, required: true, enum: PRODUCT_TYPES })
  type: ProductType;

  @Prop({ type: Number, required: true })
  units: number;

  @Prop({ type: Number, required: true })
  priceHalalas: number;

  @Prop({ type: String, default: null })
  appleProductId: string | null;

  @Prop({ type: Boolean, required: true })
  active: boolean;

  @Prop({ type: Number, required: true })
  sortOrder: number;
}
const ServiceProductSnapshotSchema = SchemaFactory.createForClass(
  ServiceProductSnapshot,
);

/**
 * One change to a product, and the super admin who made it (Payment task
 * 6). Creating a product is its first change, with no `before`.
 * Append-only.
 */
@Schema({ collection: 'service_product_history' })
export class ServiceProductHistory {
  @Prop({ type: Types.ObjectId, ref: 'ServiceProduct', required: true })
  productId: Types.ObjectId;

  @Prop({ type: String, required: true })
  service: string;

  /** The product's version after the change. */
  @Prop({ type: Number, required: true })
  version: number;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  changedBy: Types.ObjectId;

  @Prop({ type: Date, required: true })
  changedAt: Date;

  /** `null` for the change that created the product. */
  @Prop({ type: ServiceProductSnapshotSchema, default: null })
  before: ServiceProductSnapshot | null;

  @Prop({ type: ServiceProductSnapshotSchema, required: true })
  after: ServiceProductSnapshot;
}

export type ServiceProductHistoryDocument =
  HydratedDocument<ServiceProductHistory>;
export const ServiceProductHistorySchema = SchemaFactory.createForClass(
  ServiceProductHistory,
);

ServiceProductHistorySchema.index(
  { productId: 1, version: -1 },
  { unique: true },
);

appendOnly(ServiceProductHistorySchema, PRODUCT_HISTORY_IMMUTABLE_MESSAGE);
