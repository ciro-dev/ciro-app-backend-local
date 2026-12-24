import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { BullModule } from '@nestjs/bullmq';
import { CiroFuelTransactionsService } from './ciro-fuel-transactions.service';
import { CiroFuelTransactionsController } from './ciro-fuel-transactions.controller';
import {
  CiroFuelTransaction,
  CiroFuelTransactionSchema,
} from './schemas/ciro-fuel-transaction.schema';
import { CiroFuelTransactionsRepository } from './ciro-fuel-transactions.repository';
import { TransactionsModule } from '../../transactions/transactions.module';
import { WalletModule } from '../../wallet/wallet.module';
import {
  CIRO_FUEL_PAYMENT_CONFIG,
  CIRO_FUEL_PAYMENT_QUEUE,
  readPaymentConfig,
} from './ciro-fuel-payment.constants';
import { CiroFuelPaymentsService } from './ciro-fuel-payments.service';
import { CiroFuelPaymentWalletService } from './ciro-fuel-payment-wallet.service';
import { CiroFuelPaymentsProcessor } from './ciro-fuel-payments.processor';
import { ciroFuelTransferProvider } from './mock-card-transfer.provider';
import { CIRO_FUEL_TRANSFER_PROVIDER } from './payment-transfer.provider';
import {
  PaymentVerification,
  PaymentVerificationSchema,
} from '../payment-verifications/schemas/payment-verification.schema';
import { FuelNotificationsService } from './fuel-notifications.service';
import { NotificationsModule } from '../../notifications/notifications.module';
import { UsersModule } from '../../users/users.module';
import { CarsModule } from '../cars/cars.module';

@Module({
  imports: [
    TransactionsModule,
    WalletModule,
    NotificationsModule,
    UsersModule,
    CarsModule,
    BullModule.registerQueue({ name: CIRO_FUEL_PAYMENT_QUEUE }),
    // PaymentVerification is registered directly, read-only, for the sweep
    // that finds accepted verifications without a transaction.
    // PaymentVerificationsModule imports this module, so importing it back
    // would be a cycle.
    MongooseModule.forFeature([
      { name: CiroFuelTransaction.name, schema: CiroFuelTransactionSchema },
      { name: PaymentVerification.name, schema: PaymentVerificationSchema },
    ]),
  ],
  controllers: [CiroFuelTransactionsController],
  providers: [
    CiroFuelTransactionsService,
    CiroFuelTransactionsRepository,
    CiroFuelPaymentWalletService,
    CiroFuelPaymentsService,
    CiroFuelPaymentsProcessor,
    FuelNotificationsService,
    ciroFuelTransferProvider,
    {
      provide: CIRO_FUEL_PAYMENT_CONFIG,
      inject: [ConfigService],
      useFactory: readPaymentConfig,
    },
  ],
  exports: [
    CiroFuelTransactionsService,
    FuelNotificationsService,
    // Session start refuses fuel when the provider cannot pay a station.
    CIRO_FUEL_TRANSFER_PROVIDER,
  ],
})
export class CiroFuelTransactionsModule {}
