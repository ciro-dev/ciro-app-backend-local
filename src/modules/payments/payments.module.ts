import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersModule } from '../users/users.module';
import { WalletModule } from '../wallet/wallet.module';
import { PaymentHandlerRegistry } from './payment-handler';
import {
  PAYMENT_PROVIDERS,
  PaymentProvider,
  PaymentProviderSelector,
} from './payment-provider';
import {
  PAYMENTS_CONFIG,
  PAYMENTS_QUEUE,
  readPaymentsConfig,
} from './payments.config';
import { PaymentsAdminController } from './payments-admin.controller';
import { PaymentsAdminService } from './payments-admin.service';
import { PaymentsRepository } from './payments.repository';
import { PaymentsService } from './payments.service';
import { PaymentsSweepProcessor } from './payments-sweep.processor';
import { PaymentsSweepService } from './payments-sweep.service';
import { PaymentsWebhookController } from './payments-webhook.controller';
import { EdfaPayProvider } from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';
import { Payment, PaymentSchema } from './schemas/payment.schema';

/**
 * Every payment, its purpose and its status. A service that sells something
 * registers a `PaymentHandler` and calls `PaymentsService.start`. A recovery
 * job settles what a missed callback left open, and /admin/payments lets a
 * person resolve the rest.
 */
@Module({
  imports: [
    HttpModule,
    MongooseModule.forFeature([{ name: Payment.name, schema: PaymentSchema }]),
    BullModule.registerQueue({ name: PAYMENTS_QUEUE }),
    UsersModule,
    WalletModule,
  ],
  controllers: [PaymentsWebhookController, PaymentsAdminController],
  providers: [
    PaymentsRepository,
    PaymentHandlerRegistry,
    EdfaPayProvider,
    MockPaymentProvider,
    {
      provide: PAYMENT_PROVIDERS,
      useFactory: (...providers: PaymentProvider[]) => providers,
      inject: [EdfaPayProvider, MockPaymentProvider],
    },
    PaymentProviderSelector,
    {
      provide: PAYMENTS_CONFIG,
      useFactory: readPaymentsConfig,
      inject: [ConfigService],
    },
    PaymentsService,
    PaymentsSweepService,
    PaymentsSweepProcessor,
    PaymentsAdminService,
  ],
  exports: [PaymentsService, PaymentHandlerRegistry],
})
export class PaymentsModule {}
