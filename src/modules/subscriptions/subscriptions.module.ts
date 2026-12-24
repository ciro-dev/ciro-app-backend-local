import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ServiceBalanceEntriesRepository } from './repositories/service-balance-entries.repository';
import { ServiceProductHistoryRepository } from './repositories/service-product-history.repository';
import { ServiceProductsRepository } from './repositories/service-products.repository';
import { ServiceSubscriptionsRepository } from './repositories/service-subscriptions.repository';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntrySchema,
} from './schemas/service-balance-entry.schema';
import {
  ServiceProductHistory,
  ServiceProductHistorySchema,
} from './schemas/service-product-history.schema';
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
import { ServiceProductsService } from './service-products.service';
import { SubscriptionsService } from './subscriptions.service';

/**
 * Each service keeps its own balance per user here (Payment task 5), and
 * the products it sells (Payment task 6). Services read and change a
 * balance only through `SubscriptionsService`, and read products only
 * through `ServiceProductsService`; the collections are not exported. The
 * admin routes live in `ServiceProductsAdminModule`, because their guard
 * needs `UsersModule`, which imports this module.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ServiceProduct.name, schema: ServiceProductSchema },
      {
        name: ServiceProductHistory.name,
        schema: ServiceProductHistorySchema,
      },
      { name: ServiceSubscription.name, schema: ServiceSubscriptionSchema },
      { name: ServiceBalanceEntry.name, schema: ServiceBalanceEntrySchema },
    ]),
  ],
  providers: [
    { provide: SUBSCRIPTION_SERVICES, useValue: DEFAULT_SUBSCRIPTION_SERVICES },
    ServiceSubscriptionsRepository,
    ServiceBalanceEntriesRepository,
    ServiceProductsRepository,
    ServiceProductHistoryRepository,
    SubscriptionsService,
    ServiceProductsService,
  ],
  exports: [SubscriptionsService, ServiceProductsService],
})
export class SubscriptionsModule {}
