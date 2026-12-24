import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PaymentsService } from '../../payments/payments.service';
import { readRawWebhookBody } from '../../payments/raw-webhook-body';
import type { RawWebhookRequest } from '../../payments/raw-webhook-body';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import { CreateCiroFuelPaymentDto } from './dto/create-ciro-fuel-payment.dto';
import { WALLET_TOP_UP_PURPOSE } from './wallet-top-up.handler';

interface AuthedRequest {
  user: { userId: string };
}

/** The app reads this shape. It must not change. */
function toCheckoutResponse(payment: PaymentDocument) {
  return {
    paymentId: payment._id,
    orderId: payment.orderId,
    amountHalalas: payment.amountHalalas,
    currency: 'SAR',
    status: payment.status,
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
  ) {
    const { payment } = await this.payments.start({
      userId: req.user.userId,
      purpose: WALLET_TOP_UP_PURPOSE,
      amountHalalas: dto.amountHalalas,
      idempotencyKey,
      email: dto.email,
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
   * The old EdfaPay webhook path. Kept until the EdfaPay dashboard points at
   * POST /payments/webhook/edfapay; both run the same code.
   */
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  handleWebhook(
    @Request() req: RawWebhookRequest,
    @Headers('x-edfapay-signature') signature?: string,
  ) {
    return this.payments.handleEdfaPayWebhook(
      readRawWebhookBody(req),
      signature,
    );
  }
}
