import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisThrottlerStorage } from './common/throttler/redis-throttler.storage';
import { BullModule } from '@nestjs/bullmq';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { UsersModule } from './modules/users/users.module';
import { AuthModule } from './modules/auth/auth.module';
import { RedisModule } from './modules/redis/redis.module';
import { ChatModule } from './modules/chat/chat.module';
import { StatusModule } from './modules/status/status.module';
import { VideoModule } from './modules/video/video.module';
import { MapModule } from './modules/map/map.module';
import { TranslationModule } from './modules/translation/translation.module';
import { ModerationModule } from './modules/moderation/moderation.module';
import { ReelsModule } from './modules/reels/reels.module';
import { AppLinksModule } from './modules/app-links/app-links.module';
import { FuelPricesModule } from './modules/ciro-fuel/fuel-prices/fuel-prices.module';
import { StationsModule } from './modules/ciro-fuel/stations/stations.module';
import { CarsModule } from './modules/ciro-fuel/cars/cars.module';
import { CarOwnershipsModule } from './modules/ciro-fuel/car-ownerships/car-ownerships.module';
import { DriverInvitationsModule } from './modules/ciro-fuel/driver-invitations/driver-invitations.module';
import { OwnerDriversModule } from './modules/ciro-fuel/owner-drivers/owner-drivers.module';
import { PaymentVerificationsModule } from './modules/ciro-fuel/payment-verifications/payment-verifications.module';
import { CiroFuelTransactionsModule } from './modules/ciro-fuel/ciro-fuel-transactions/ciro-fuel-transactions.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { OpsAlertModule } from './common/ops-alert/ops-alert.module';
import { envSchema } from './config/env.schema';
import { mongoUri } from './config/mongo-uri';
import { devModules } from './dev-modules';
import { answerNotFound, HIDDEN_CONTROLLERS } from './hidden-features';
import { WalletModule } from './modules/wallet/wallet.module';
import { FamilyCoreModule } from './modules/family-core/family-core.module';
import { CardsModule } from './modules/cards/cards.module';
import { FamilyModule } from './modules/family/family.module';
import { AllowanceModule } from './modules/allowance/allowance.module';
import { AllowanceRequestsModule } from './modules/allowance-requests/allowance-requests.module';
import { CiroFuelPaymentModule } from './modules/ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { ServiceProductsAdminModule } from './modules/subscriptions/admin/products-admin.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';

const DEV_MODULES = devModules();

@Module({
  imports: [
    // Configure Environment Variables Globally
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envSchema,
    }),

    // Configure Throttler Module
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        throttlers: [
          {
            ttl: 60000,
            limit: 100, // 100 requests per minute by default
          },
        ],
        storage: new RedisThrottlerStorage(
          config.get<string>('REDIS_URL') || 'redis://localhost:6379',
        ),
      }),
    }),

    // Configure BullMQ Module
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: {
          url:
            configService.get<string>('REDIS_URL') || 'redis://localhost:6379',
          // Required by BullMQ Workers (v3 reels-moderation queue is the
          // first Worker this app runs) — blocking commands are
          // incompatible with ioredis's default per-request retry cap.
          maxRetriesPerRequest: null,
        },
      }),
    }),

    // Configure MongoDB Connection
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        uri: mongoUri(configService),
        retryWrites: true,
        w: 'majority',
      }),
      inject: [ConfigService],
    }),

    // Ops alerts (026, FR-022): global, used by the ledger and payouts
    OpsAlertModule,

    // Application Modules
    UsersModule,
    AuthModule,
    RedisModule,
    ChatModule,
    StatusModule,
    VideoModule,
    MapModule,
    TranslationModule,
    ReelsModule,
    ModerationModule,
    AppLinksModule,
    FuelPricesModule,
    StationsModule,
    CarsModule,
    CarOwnershipsModule,
    DriverInvitationsModule,
    OwnerDriversModule,
    PaymentVerificationsModule,
    CiroFuelTransactionsModule,
    TransactionsModule,
    PaymentsModule,
    ServiceProductsAdminModule,
    CiroFuelPaymentModule,

    // Kids allowance (specs/026-kids-allowance-watch)
    WalletModule,
    FamilyCoreModule,
    CardsModule,
    FamilyModule,
    AllowanceModule,
    AllowanceRequestsModule,

    AccountDeletionModule,
    ...DEV_MODULES,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    if (process.env.NODE_ENV === 'production') {
      consumer.apply(answerNotFound).forRoutes(...HIDDEN_CONTROLLERS);
    }
  }
}
