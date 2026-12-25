import { Module } from '@nestjs/common';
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
import { devModules } from './dev-modules';
import { WalletModule } from './modules/wallet/wallet.module';
import { FamilyCoreModule } from './modules/family-core/family-core.module';
import { CardsModule } from './modules/cards/cards.module';
import { FamilyModule } from './modules/family/family.module';
import { AllowanceModule } from './modules/allowance/allowance.module';
import { AllowanceRequestsModule } from './modules/allowance-requests/allowance-requests.module';
import * as Joi from 'joi';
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
      validationSchema: Joi.object({
        PORT: Joi.number().default(3000),
        MONGODB_URI: Joi.string().required(),
        REDIS_URL: Joi.string().default('redis://localhost:6379'),
        JWT_SECRET: Joi.string().required(),
        JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),
        JWT_REFRESH_EXPIRES_IN: Joi.string().default('7d'),
        LIVEKIT_API_KEY: Joi.string().required(),
        LIVEKIT_API_SECRET: Joi.string().required(),
        LIVEKIT_WS_URL: Joi.string().required(),

        // On-Demand Real-time Video Call Translation (specs/001-realtime-call-translation)
        GOOGLE_APPLICATION_CREDENTIALS: Joi.string().optional().allow(''),
        GOOGLE_APPLICATION_CREDENTIALS_JSON: Joi.string().optional().allow(''),
        GOOGLE_PROJECT_ID: Joi.string().optional().allow(''),
        TRANSLATION_PRIMARY_LANGUAGE: Joi.string().default('en-US'),
        TRANSLATION_CANDIDATE_LANGUAGES:
          Joi.string().default('ar-SA,fr-FR,es-ES'),
        TRANSLATION_INTERIM_RATE_PER_SEC: Joi.number().default(2),
        TRANSLATION_IDLE_GRACE_MS: Joi.number().default(10000),
        TRANSLATION_LOW_BALANCE_SECONDS: Joi.number().default(30),
        TRANSLATION_ACTIVATION_MIN_SECONDS: Joi.number().default(1),
        TRANSLATION_WORKER_ROLE: Joi.string().default('translation-worker'),

        // Reels content moderation (specs/021-reels-video-feed, v3 upload).
        // The provider is chosen in `ai_service_configs`.
        SIGHTENGINE_API_USER: Joi.string().optional().allow(''),
        SIGHTENGINE_API_SECRET: Joi.string().optional().allow(''),

        // Reels reporting & reposting (specs/021-reels-video-feed, v4)
        REEL_REPORT_AUTOHIDE_THRESHOLD: Joi.number().default(25),
        REEL_REPORT_DAILY_LIMIT: Joi.number().default(20),
        ADMIN_API_KEY: Joi.string().optional().allow(''),
        // EdfaPay Checkout. The client key turns it on; the password and the
        // return URL are required with it. The `is` schemas need `.required()`:
        // without it they also match a missing client key. Without EdfaPay
        // settings the server starts and top-up answers 503. EDFAPAY_CURRENCY
        // is not read: payments are in SAR.
        EDFAPAY_CLIENT_KEY: Joi.string().optional().allow(''),
        EDFAPAY_PASSWORD: Joi.when('EDFAPAY_CLIENT_KEY', {
          is: Joi.string().min(1).required(),
          then: Joi.string().min(1).required(),
          otherwise: Joi.string().optional().allow(''),
        }),
        EDFAPAY_RETURN_URL: Joi.when('EDFAPAY_CLIENT_KEY', {
          is: Joi.string().min(1).required(),
          then: Joi.string()
            .uri({ scheme: ['https'] })
            .required(),
          otherwise: Joi.string()
            .uri({ scheme: ['https'] })
            .optional()
            .allow(''),
        }),
        // Empty uses the EdfaPay provider's default checkout URL.
        EDFAPAY_PAYMENT_URL: Joi.string()
          .uri({ scheme: ['https'] })
          .pattern(/^https:\/\/([a-z0-9-]+\.)*edfapay\.com\//i)
          .messages({
            'string.pattern.base':
              'EDFAPAY_PAYMENT_URL must be an https URL on edfapay.com',
          })
          .optional()
          .allow(''),
        // Apple in-app purchase (Payment task 7). Checked at startup only when
        // a PAYMENT_PROVIDER_* setting names `apple`: the bundle ID is then
        // required, and the app's Apple ID too in production.
        APPLE_BUNDLE_ID: Joi.string().optional().allow(''),
        APPLE_APP_APPLE_ID: Joi.string()
          .pattern(/^[1-9][0-9]*$/)
          .messages({
            'string.pattern.base':
              "APPLE_APP_APPLE_ID must be the app's numeric Apple ID",
          })
          .optional()
          .allow(''),
        APPLE_SANDBOX_USER_IDS: Joi.string().optional().allow(''),

        // Kids allowance (specs/026-kids-allowance-watch)
        ISSUER_PROVIDER: Joi.string().valid('stub').default('stub'),
        ALLOWANCE_MAX_AMOUNT_HALALAS: Joi.number()
          .integer()
          .min(1)
          .default(1000000),
        ALLOWANCE_MAX_REQUEST_HALALAS: Joi.number()
          .integer()
          .min(1)
          .default(50000),
        APNS_KEY_ID: Joi.string().optional().allow(''),
        APNS_TEAM_ID: Joi.string().optional().allow(''),
        APNS_PRIVATE_KEY: Joi.string().optional().allow(''),
        APNS_WATCH_TOPIC: Joi.string().optional().allow(''),
        APNS_ENV: Joi.string()
          .valid('sandbox', 'production')
          .optional()
          .allow(''),
        OPS_ALERT_WEBHOOK_URL: Joi.string().uri().optional().allow(''),

        // SMS (login OTP). 'none' logs the message and uses the fixed dev
        // code 123456; 'taqnyat' sends real SMS and needs a key and sender.
        // 'none' is refused in production: there every login code would be
        // the known 123456 and no SMS would ever be sent.
        SMS_PROVIDER: Joi.string()
          .valid('none', 'taqnyat')
          .default('none')
          .when('NODE_ENV', {
            is: 'production',
            then: Joi.string().invalid('none').required(),
          }),
        // `.invalid('')` is needed: the base `.allow('')` survives the
        // conditional merge and would let an empty string satisfy `.required()`.
        SMS_API_KEY: Joi.string()
          .allow('')
          .default('')
          .when('SMS_PROVIDER', {
            is: 'taqnyat',
            then: Joi.string().min(1).invalid('').required(),
          }),
        SMS_SENDER_ID: Joi.string()
          .allow('')
          .default('')
          .when('SMS_PROVIDER', {
            is: 'taqnyat',
            then: Joi.string().min(1).invalid('').required(),
          }),
        SMS_ENDPOINT_URL: Joi.string()
          .uri()
          .default('https://api.taqnyat.sa/v1/messages'),

        // Links that open the app (profile QR code). Defaults are in
        // src/modules/app-links/app-links.util.ts.
        APP_LINK_BASE_URL: Joi.string().uri().optional().allow(''),
        IOS_APP_ID: Joi.string().optional().allow(''),
        ANDROID_PACKAGE_NAME: Joi.string().optional().allow(''),
        ANDROID_CERT_SHA256: Joi.string().optional().allow(''),
      }),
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
        uri: configService.get<string>('MONGODB_URI_REPLICA'),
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
export class AppModule {}
