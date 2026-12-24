import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersModule } from '../users/users.module';
import { WalletModule } from '../wallet/wallet.module';
import { APPLE_CONFIG, readAppleConfig } from './apple/apple.config';
import { ApplePaymentProvider } from './apple/apple.provider';
import { AppleTransactionsService } from './apple/apple-transactions.service';
import {
  APPLE_VERIFIER,
  AppStoreSignatureVerifier,
} from './apple/apple-verifier';
import { PaymentHandlerRegistry } from './payment-handler';
import {
  PAYMENT_PROVIDERS,
  PaymentProvider,
  PaymentProviderSelector,
} from './payment-provider';
import { PaymentRefundsService } from './payment-refunds.service';
import {
  PAYMENTS_CONFIG,
  PAYMENTS_QUEUE,
  readPaymentsConfig,
} from './payments.config';
import { PaymentsAdminController } from './payments-admin.controller';
import { PaymentsAdminService } from './payments-admin.service';
import { PaymentsController } from './payments.controller';
import { PaymentsRepository } from './payments.repository';
import { PaymentsService } from './payments.service';
import { PaymentsSweepProcessor } from './payments-sweep.processor';
import { PaymentsSweepService } from './payments-sweep.service';
import { PaymentsWebhookController } from './payments-webhook.controller';
import { EdfaPayProvider } from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';
import { Payment, PaymentSchema } from './schemas/payment.schema';
import {
  StoreAccountToken,
  StoreAccountTokenSchema,
} from './schemas/store-account-token.schema';
import { StoreAccountTokensRepository } from './store-account-tokens.repository';

/**
 * Every payment, its purpose and its status. A service that sells something
 * registers a `PaymentHandler` and calls `PaymentsService.start`. A recovery
 * job settles what a missed callback left open, and /admin/payments lets a
 * person resolve the rest. On iPhone, Apple's in-app purchase takes the
 * money, and Apple's signed transactions credit it.
 */
@Module({
  imports: [
    HttpModule,
    MongooseModule.forFeature([
      { name: Payment.name, schema: PaymentSchema },
      { name: StoreAccountToken.name, schema: StoreAccountTokenSchema },
    ]),
    BullModule.registerQueue({ name: PAYMENTS_QUEUE }),
    UsersModule,
    WalletModule,
  ],
  controllers: [
    PaymentsController,
    PaymentsWebhookController,
    PaymentsAdminController,
  ],
  providers: [
    PaymentsRepository,
    StoreAccountTokensRepository,
    PaymentHandlerRegistry,
    {
      provide: APPLE_CONFIG,
      useFactory: readAppleConfig,
      inject: [ConfigService],
    },
    { provide: APPLE_VERIFIER, useClass: AppStoreSignatureVerifier },
    EdfaPayProvider,
    MockPaymentProvider,
    ApplePaymentProvider,
    {
      provide: PAYMENT_PROVIDERS,
      useFactory: (...providers: PaymentProvider[]) => providers,
      inject: [EdfaPayProvider, MockPaymentProvider, ApplePaymentProvider],
    },
    PaymentProviderSelector,
    {
      provide: PAYMENTS_CONFIG,
      useFactory: readPaymentsConfig,
      inject: [ConfigService],
    },
    PaymentsService,
    PaymentRefundsService,
    AppleTransactionsService,
    PaymentsSweepService,
    PaymentsSweepProcessor,
    PaymentsAdminService,
  ],
  exports: [PaymentsService, PaymentHandlerRegistry],
})
export class PaymentsModule {}
