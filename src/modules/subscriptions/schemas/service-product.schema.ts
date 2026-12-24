import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { PRODUCT_TYPES, type ProductType } from '../subscription.types';

const positiveWholeNumber = (field: string) => ({
  validator: (v: number) => Number.isSafeInteger(v) && v > 0,
  message: `${field} must be a whole number above 0`,
});

/**
 * Something a service sells (Payment task 5). `units` count in the
 * service's unit, such as seconds. Packages and prices change only through
 * the admin routes of Payment task 6, never in code. Products are never
 * deleted: `active: false` stops selling one.
 */
@Schema({ collection: 'service_products', timestamps: true })
export class ServiceProduct {
  @Prop({ type: String, required: true })
  service: string;

  @Prop({ type: String, required: true, trim: true })
  name: string;

  @Prop({ type: String, required: true, enum: PRODUCT_TYPES })
  type: ProductType;

  @Prop({
    type: Number,
    required: true,
    validate: positiveWholeNumber('units'),
  })
  units: number;

  @Prop({
    type: Number,
    required: true,
    validate: positiveWholeNumber('priceHalalas'),
  })
  priceHalalas: number;

  /** The App Store product that sells this package on iPhone. */
  @Prop({ type: String })
  appleProductId?: string;

  @Prop({ type: Boolean, default: true })
  active: boolean;

  @Prop({ type: Number, default: 0 })
  sortOrder: number;

  /** Every change must send the current version (Payment task 6). */
  @Prop({ type: Number, default: 1, validate: positiveWholeNumber('version') })
  version: number;

  createdAt?: Date;
  updatedAt?: Date;
}

export type ServiceProductDocument = HydratedDocument<ServiceProduct>;
export const ServiceProductSchema =
  SchemaFactory.createForClass(ServiceProduct);

ServiceProductSchema.index({ service: 1, active: 1, sortOrder: 1 });
ServiceProductSchema.index(
  { appleProductId: 1 },
  {
    unique: true,
    partialFilterExpression: { appleProductId: { $type: 'string' } },
  },
);
