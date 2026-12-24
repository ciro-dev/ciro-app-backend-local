import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import {
  AppleTransactionsService,
  type AppleTransactionAnswer,
} from './apple/apple-transactions.service';
import { AppleTransactionDto } from './dto/apple.dto';
import {
  appStatusOf,
  PaymentsService,
  type AppPaymentStatus,
} from './payments.service';

/** A payment as its payer sees it (contract: GET /payments/:id). */
export interface PaymentView {
  paymentId: string;
  purpose: string;
  status: AppPaymentStatus;
}

/** A user's own payments. */
@Controller('payments')
@UseGuards(JwtAuthGuard)
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly apple: AppleTransactionsService,
  ) {}

  /** Only the user who paid sees the payment. Anyone else gets 404. */
  @Get(':id')
  async get(
    @Req() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PaymentView> {
    const payment = await this.payments.findForUser(id, req.user.userId);
    return {
      paymentId: payment._id,
      purpose: payment.purpose,
      status: appStatusOf(payment.status),
    };
  }

  /**
   * The signed transaction from Apple's payment sheet. The app calls
   * `completePurchase` only after this answers, so a paid purchase is never
   * lost. The same transaction gets the same answer.
   */
  @Post('apple/transactions')
  @HttpCode(HttpStatus.OK)
  submitAppleTransaction(
    @Req() req: AuthedRequest,
    @Body() dto: AppleTransactionDto,
  ): Promise<AppleTransactionAnswer> {
    return this.apple.submit(
      req.user.userId,
      dto.signedTransaction,
      dto.paymentId,
    );
  }
}
