import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersModule } from '../users/users.module';
import { WalletModule } from '../wallet/wallet.module';
import { PaymentHandlerRegistry } from './payment-handler';
import {
  PAYMENT_PROVIDERS,
  PaymentProvider,
  PaymentProviderSelector,
} from './payment-provider';
import { PaymentsRepository } from './payments.repository';
import { PaymentsService } from './payments.service';
import { PaymentsWebhookController } from './payments-webhook.controller';
import { EdfaPayProvider } from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';
import { Payment, PaymentSchema } from './schemas/payment.schema';

/**
 * Every payment, its purpose and its status. A service that sells something
 * registers a `PaymentHandler` and calls `PaymentsService.start`.
 */
@Module({
  imports: [
    HttpModule,
    MongooseModule.forFeature([{ name: Payment.name, schema: PaymentSchema }]),
    UsersModule,
    WalletModule,
  ],
  controllers: [PaymentsWebhookController],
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
    PaymentsService,
  ],
  exports: [PaymentsService, PaymentHandlerRegistry],
})
export class PaymentsModule {}
