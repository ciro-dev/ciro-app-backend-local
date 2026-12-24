import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import { BaseRepository } from '../../../common/repositories/base.repository';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntryDocument,
} from '../schemas/service-balance-entry.schema';

export type NewBalanceEntry = Omit<ServiceBalanceEntry, 'createdAt'>;

@Injectable()
export class ServiceBalanceEntriesRepository extends BaseRepository<ServiceBalanceEntryDocument> {
  constructor(
    @InjectModel(ServiceBalanceEntry.name)
    model: Model<ServiceBalanceEntryDocument>,
  ) {
    super(model);
  }

  async insert(
    entry: NewBalanceEntry,
    session: ClientSession,
  ): Promise<ServiceBalanceEntryDocument> {
    const [doc] = await this.model.create([entry], { session });
    return doc;
  }

  findByIdempotencyKey(
    key: string,
    session?: ClientSession,
  ): Promise<ServiceBalanceEntryDocument | null> {
    return this.model
      .findOne({ idempotencyKey: key })
      .session(session ?? null)
      .exec();
  }
}
