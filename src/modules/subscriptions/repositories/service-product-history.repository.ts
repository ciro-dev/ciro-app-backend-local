import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { BaseRepository } from '../../../common/repositories/base.repository';
import {
  ServiceProductHistory,
  ServiceProductHistoryDocument,
} from '../schemas/service-product-history.schema';

@Injectable()
export class ServiceProductHistoryRepository extends BaseRepository<ServiceProductHistoryDocument> {
  constructor(
    @InjectModel(ServiceProductHistory.name)
    model: Model<ServiceProductHistoryDocument>,
  ) {
    super(model);
  }

  async insert(
    change: ServiceProductHistory,
    session: ClientSession,
  ): Promise<void> {
    await this.model.create([change], { session });
  }

  /** Newest first. */
  findForProduct(
    productId: Types.ObjectId,
    limit: number,
  ): Promise<ServiceProductHistory[]> {
    return this.model
      .find({ productId })
      .sort({ version: -1 })
      .limit(limit)
      .lean<ServiceProductHistory[]>()
      .exec();
  }
}
