import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ServiceBalanceEntriesRepository } from './repositories/service-balance-entries.repository';
import { ServiceSubscriptionsRepository } from './repositories/service-subscriptions.repository';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntrySchema,
} from './schemas/service-balance-entry.schema';
import {
  ServiceProduct,
  ServiceProductSchema,
} from './schemas/service-product.schema';
import {
  ServiceSubscription,
  ServiceSubscriptionSchema,
} from './schemas/service-subscription.schema';
import {
  DEFAULT_SUBSCRIPTION_SERVICES,
  SUBSCRIPTION_SERVICES,
} from './subscription-services';
import { SubscriptionsService } from './subscriptions.service';

/**
 * Each service keeps its own balance per user here (Payment task 5).
 * Services read and change a balance only through `SubscriptionsService`;
 * the collections are not exported. Products have their schema only:
 * Payment task 6 adds the admin routes, and Task 10 lists them.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ServiceProduct.name, schema: ServiceProductSchema },
      { name: ServiceSubscription.name, schema: ServiceSubscriptionSchema },
      { name: ServiceBalanceEntry.name, schema: ServiceBalanceEntrySchema },
    ]),
  ],
  providers: [
    { provide: SUBSCRIPTION_SERVICES, useValue: DEFAULT_SUBSCRIPTION_SERVICES },
    ServiceSubscriptionsRepository,
    ServiceBalanceEntriesRepository,
    SubscriptionsService,
  ],
  exports: [SubscriptionsService],
})
export class SubscriptionsModule {}
