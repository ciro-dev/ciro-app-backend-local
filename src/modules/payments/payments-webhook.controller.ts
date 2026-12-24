import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { AppleTransactionsService } from './apple/apple-transactions.service';
import { AppleNotificationDto } from './dto/apple.dto';
import { PaymentsService } from './payments.service';
import { ProviderCallbackInterceptor } from './provider-callback';

@Controller('payments/webhook')
export class PaymentsWebhookController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly apple: AppleTransactionsService,
  ) {}

  /** EdfaPay's callback. Its URL is set in the EdfaPay dashboard. */
  @Post('edfapay')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(ProviderCallbackInterceptor)
  handleEdfaPay(@Body() fields: Record<string, unknown>) {
    return this.payments.handleEdfaPayCallback(fields ?? {});
  }

  /**
   * App Store Server Notifications V2. Its URL is set in App Store Connect,
   * for production and for sandbox. Apple signs each notification, so no
   * secret is needed. Any answer but 200 makes Apple send it again later.
   */
  @Post('apple')
  @HttpCode(HttpStatus.OK)
  async handleApple(
    @Body() dto: AppleNotificationDto,
  ): Promise<{ status: 'received' }> {
    await this.apple.notify(dto.signedPayload);
    return { status: 'received' };
  }
}
