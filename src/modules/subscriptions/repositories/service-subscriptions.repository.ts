import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { BaseRepository } from '../../../common/repositories/base.repository';
import {
  ServiceSubscription,
  ServiceSubscriptionDocument,
} from '../schemas/service-subscription.schema';

@Injectable()
export class ServiceSubscriptionsRepository extends BaseRepository<ServiceSubscriptionDocument> {
  constructor(
    @InjectModel(ServiceSubscription.name)
    model: Model<ServiceSubscriptionDocument>,
  ) {
    super(model);
  }

  findFor(
    userId: Types.ObjectId,
    service: string,
    session?: ClientSession,
  ): Promise<ServiceSubscriptionDocument | null> {
    return this.model
      .findOne({ userId, service })
      .session(session ?? null)
      .exec();
  }

  /**
   * Adds `units` to the balance, and creates the subscription with `unit`
   * on the first grant. Returns the subscription after the change.
   */
  add(
    userId: Types.ObjectId,
    service: string,
    unit: string,
    units: number,
    session: ClientSession,
  ): Promise<ServiceSubscriptionDocument> {
    return this.model
      .findOneAndUpdate(
        { userId, service },
        {
          $inc: { balanceUnits: units },
          $setOnInsert: { unit, status: 'active' },
        },
        {
          upsert: true,
          returnDocument: 'after',
          setDefaultsOnInsert: false,
          session,
        },
      )
      .exec();
  }

  /**
   * Takes `units` from the balance if it holds them. Returns the
   * subscription after the change, or null when the balance was too low.
   */
  take(
    subscriptionId: Types.ObjectId,
    units: number,
    session: ClientSession,
  ): Promise<ServiceSubscriptionDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: subscriptionId, balanceUnits: { $gte: units } },
        { $inc: { balanceUnits: -units } },
        { returnDocument: 'after', session },
      )
      .exec();
  }
}
