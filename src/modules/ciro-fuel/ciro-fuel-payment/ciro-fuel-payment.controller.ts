import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Post,
  Request,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PaymentStatus } from '../../payments/enums/payment-status.enum';
import { PaymentsService } from '../../payments/payments.service';
import { ProviderCallbackInterceptor } from '../../payments/provider-callback';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import { CreateCiroFuelPaymentDto } from './dto/create-ciro-fuel-payment.dto';
import { WALLET_TOP_UP_PURPOSE } from './wallet-top-up.handler';

interface AuthedRequest {
  user: { userId: string };
}

/**
 * The app knows four statuses. A payment in review may still be credited,
 * so the app keeps waiting; a refunded one did not top up the wallet.
 */
function appStatus(status: PaymentStatus): PaymentStatus {
  switch (status) {
    case PaymentStatus.NEEDS_REVIEW:
      return PaymentStatus.PENDING;
    case PaymentStatus.REFUNDED:
      return PaymentStatus.FAILED;
    default:
      return status;
  }
}

/** The app reads this shape. It must not change. */
function toCheckoutResponse(payment: PaymentDocument) {
  return {
    paymentId: payment._id,
    orderId: payment.orderId,
    amountHalalas: payment.amountHalalas,
    currency: 'SAR',
    status: appStatus(payment.status),
    redirectUrl: payment.redirectUrl,
    providerTransactionId: payment.providerTransactionId,
    providerStatus: payment.providerStatus,
  };
}

/** Wallet top-up, on top of the payments module. */
@Controller('ciro-fuel-payment')
export class CiroFuelPaymentController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('checkout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async createCheckout(
    @Request() req: AuthedRequest,
    @IdempotencyKey() idempotencyKey: string,
    @Body() dto: CreateCiroFuelPaymentDto,
    @Ip() payerIp?: string,
  ) {
    const { payment } = await this.payments.start({
      userId: req.user.userId,
      purpose: WALLET_TOP_UP_PURPOSE,
      amountHalalas: dto.amountHalalas,
      idempotencyKey,
      email: dto.email,
      payerIp,
    });
    return toCheckoutResponse(payment);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  async getPayment(@Request() req: AuthedRequest, @Param('id') id: string) {
    return toCheckoutResponse(
      await this.payments.findForUser(
        id,
        req.user.userId,
        WALLET_TOP_UP_PURPOSE,
      ),
    );
  }

  /**
   * The old EdfaPay callback path. Kept until the EdfaPay dashboard points
   * at POST /payments/webhook/edfapay; both run the same code.
   */
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(ProviderCallbackInterceptor)
  handleWebhook(@Body() fields: Record<string, unknown>) {
    return this.payments.handleEdfaPayCallback(fields ?? {});
  }
}
