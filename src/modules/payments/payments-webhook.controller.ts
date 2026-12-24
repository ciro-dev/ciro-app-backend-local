import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Request,
} from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { readRawWebhookBody } from './raw-webhook-body';
import type { RawWebhookRequest } from './raw-webhook-body';

@Controller('payments/webhook')
export class PaymentsWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('edfapay')
  @HttpCode(HttpStatus.OK)
  handleEdfaPay(
    @Request() req: RawWebhookRequest,
    @Headers('x-edfapay-signature') signature?: string,
  ) {
    return this.payments.handleEdfaPayWebhook(
      readRawWebhookBody(req),
      signature,
    );
  }
}
