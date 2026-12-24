import { Module } from '@nestjs/common';
import { PaymentsModule } from '../../payments/payments.module';
import { WalletModule } from '../../wallet/wallet.module';
import { CiroFuelPaymentController } from './ciro-fuel-payment.controller';
import { WalletTopUpHandler } from './wallet-top-up.handler';

@Module({
  imports: [PaymentsModule, WalletModule],
  controllers: [CiroFuelPaymentController],
  providers: [WalletTopUpHandler],
})
export class CiroFuelPaymentModule {}
