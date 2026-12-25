import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { CarOwnershipsModule } from '../ciro-fuel/car-ownerships/car-ownerships.module';
import { CarsModule } from '../ciro-fuel/cars/cars.module';
import { CiroFuelPaymentModule } from '../ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.module';
import { CiroFuelTransactionsModule } from '../ciro-fuel/ciro-fuel-transactions/ciro-fuel-transactions.module';
import { FamilyCoreModule } from '../family-core/family-core.module';
import { FamilyModule } from '../family/family.module';
import { PaymentsModule } from '../payments/payments.module';
import { ReelsModule } from '../reels/reels.module';
import { StatusModule } from '../status/status.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { UsersModule } from '../users/users.module';
import { WalletModule } from '../wallet/wallet.module';
import { AccountCleanupService } from './account-cleanup.service';
import { ACCOUNT_DELETION_QUEUE } from './account-deletion.constants';
import { AccountDeletionAdminController } from './account-deletion-admin.controller';
import { AccountDeletionController } from './account-deletion.controller';
import { AccountDeletionProcessor } from './account-deletion.processor';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionsRepository } from './account-deletions.repository';
import {
  AccountDeletion,
  AccountDeletionSchema,
} from './schemas/account-deletion.schema';

/**
 * A module of its own, on top of every module that holds a user's data:
 * AuthModule or UsersModule could not import them without a cycle.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AccountDeletion.name, schema: AccountDeletionSchema },
    ]),
    BullModule.registerQueue({ name: ACCOUNT_DELETION_QUEUE }),
    UsersModule,
    AuthModule,
    WalletModule,
    PaymentsModule,
    SubscriptionsModule,
    FamilyCoreModule,
    FamilyModule,
    CarsModule,
    CarOwnershipsModule,
    CiroFuelTransactionsModule,
    CiroFuelPaymentModule,
    ReelsModule,
    StatusModule,
    ChatModule,
  ],
  controllers: [AccountDeletionController, AccountDeletionAdminController],
  providers: [
    AccountDeletionService,
    AccountCleanupService,
    AccountDeletionsRepository,
    AccountDeletionProcessor,
  ],
})
export class AccountDeletionModule {}
