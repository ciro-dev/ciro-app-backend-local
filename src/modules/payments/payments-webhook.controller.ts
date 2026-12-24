import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { ProviderCallbackInterceptor } from './provider-callback';

@Controller('payments/webhook')
export class PaymentsWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  /** EdfaPay's callback. Its URL is set in the EdfaPay dashboard. */
  @Post('edfapay')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(ProviderCallbackInterceptor)
  handleEdfaPay(@Body() fields: Record<string, unknown>) {
    return this.payments.handleEdfaPayCallback(fields ?? {});
  }
}
