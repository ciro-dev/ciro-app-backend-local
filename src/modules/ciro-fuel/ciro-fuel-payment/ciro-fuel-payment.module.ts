import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { NotificationsModule } from '../../notifications/notifications.module';
import { PaymentsModule } from '../../payments/payments.module';
import { WalletModule } from '../../wallet/wallet.module';
import { CiroFuelPaymentController } from './ciro-fuel-payment.controller';
import {
  WalletRefundRequest,
  WalletRefundRequestSchema,
} from './schemas/wallet-refund-request.schema';
import { WalletRefundsAdminController } from './wallet-refunds-admin.controller';
import { WalletRefundsRepository } from './wallet-refunds.repository';
import { WalletRefundsService } from './wallet-refunds.service';
import { WalletTopUpHandler } from './wallet-top-up.handler';

@Module({
  imports: [
    PaymentsModule,
    WalletModule,
    NotificationsModule,
    MongooseModule.forFeature([
      { name: WalletRefundRequest.name, schema: WalletRefundRequestSchema },
    ]),
  ],
  controllers: [CiroFuelPaymentController, WalletRefundsAdminController],
  providers: [
    WalletTopUpHandler,
    WalletRefundsRepository,
    WalletRefundsService,
  ],
  exports: [WalletRefundsService],
})
export class CiroFuelPaymentModule {}
