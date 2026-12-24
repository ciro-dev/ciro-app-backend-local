import { Module } from '@nestjs/common';
import { UsersModule } from '../../users/users.module';
import { SubscriptionsModule } from '../subscriptions.module';
import { ProductsAdminController } from './products-admin.controller';

/**
 * [SUPER ADMIN] `/admin/products` (Payment task 6). Kept out of
 * `SubscriptionsModule`: `SuperAdminGuard` needs `UsersModule`, which
 * imports `SubscriptionsModule`.
 */
@Module({
  imports: [SubscriptionsModule, UsersModule],
  controllers: [ProductsAdminController],
})
export class ServiceProductsAdminModule {}
