import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { BaseRepository } from '../../../common/repositories/base.repository';
import type { ProductSnapshot } from '../subscription.types';
import {
  ServiceProduct,
  ServiceProductDocument,
} from '../schemas/service-product.schema';

export type ServiceProductRecord = ServiceProduct & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

export type NewServiceProductRecord = Omit<
  ServiceProduct,
  'createdAt' | 'updatedAt'
>;

/**
 * The fields a change may set. `appleProductId` only while it is empty.
 * Everything else is fixed at creation.
 */
export type ServiceProductChanges = Partial<
  Pick<ProductSnapshot, 'name' | 'priceHalalas' | 'active' | 'sortOrder'> & {
    appleProductId: string;
  }
>;

@Injectable()
export class ServiceProductsRepository extends BaseRepository<ServiceProductDocument> {
  constructor(
    @InjectModel(ServiceProduct.name)
    model: Model<ServiceProductDocument>,
  ) {
    super(model);
  }

  /** In the order the app shows them. */
  findByService(
    service: string,
    onlyActive: boolean,
  ): Promise<ServiceProductRecord[]> {
    return this.model
      .find({ service, ...(onlyActive ? { active: true } : {}) })
      .sort({ sortOrder: 1, createdAt: 1, _id: 1 })
      .lean<ServiceProductRecord[]>()
      .exec();
  }

  findById(id: Types.ObjectId): Promise<ServiceProductRecord | null> {
    return this.model.findById(id).lean<ServiceProductRecord>().exec();
  }

  /** At most one product sells an Apple product: the index is unique. */
  findByAppleProductId(
    appleProductId: string,
  ): Promise<ServiceProductRecord | null> {
    return this.model
      .findOne({ appleProductId })
      .lean<ServiceProductRecord>()
      .exec();
  }

  async insert(
    product: NewServiceProductRecord,
    session: ClientSession,
  ): Promise<ServiceProductRecord> {
    const [doc] = await this.model.create([product], { session });
    return doc.toObject<ServiceProductRecord>();
  }

  /**
   * Applies `changes` and adds 1 to the version, only while the product
   * still has `version`. Returns the product after the change, or null when
   * another change came first.
   */
  updateAtVersion(
    id: Types.ObjectId,
    version: number,
    changes: ServiceProductChanges,
    session: ClientSession,
  ): Promise<ServiceProductRecord | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, version },
        { $set: changes, $inc: { version: 1 } },
        { returnDocument: 'after', runValidators: true, session },
      )
      .lean<ServiceProductRecord>()
      .exec();
  }
}
