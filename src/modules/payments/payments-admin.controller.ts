import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminKeyGuard } from '../../common/guards/admin-key.guard';
import {
  CompletePaymentDto,
  ListPaymentsQueryDto,
  RecordRefundDto,
} from './dto/admin-payments.dto';
import { PaymentsAdminService } from './payments-admin.service';
import type { PaymentDocument } from './schemas/payment.schema';

/** What an admin sees of a payment. The payer's email is left out. */
export function toAdminView(payment: PaymentDocument) {
  return {
    id: payment._id,
    orderId: payment.orderId,
    userId: String(payment.user),
    purpose: payment.purpose,
    referenceId: payment.referenceId,
    provider: payment.provider,
    platform: payment.platform,
    amountHalalas: payment.amountHalalas,
    status: payment.status,
    reviewReason: payment.reviewReason,
    reviewNote: payment.reviewNote,
    reviewSince: payment.reviewSince,
    creditAttempts: payment.creditAttempts ?? 0,
    lastCreditError: payment.lastCreditError,
    failureReason: payment.failureReason,
    providerStatus: payment.providerStatus,
    providerTransactionId: payment.providerTransactionId,
    paidAt: payment.paidAt,
    completedAt: payment.completedAt,
    completedByHandAt: payment.completedByHandAt,
    resolutionNote: payment.resolutionNote,
    storeProductId: payment.storeProductId,
    storeEnvironment: payment.storeEnvironment,
    storePriceMilli: payment.storePriceMilli,
    storeCurrency: payment.storeCurrency,
    refunds: (payment.refunds ?? []).map((refund) => ({
      amountHalalas: refund.amountHalalas,
      providerReference: refund.providerReference,
      reason: refund.reason,
      recordedAt: refund.recordedAt,
      reversedAt: refund.reversedAt,
    })),
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

/**
 * [ADMIN] Payment task 3: payments that need a person. Guarded by the admin
 * key only, like /admin/ledger, so no user token can reach it.
 */
@Controller('admin/payments')
@UseGuards(AdminKeyGuard)
export class PaymentsAdminController {
  constructor(private readonly admin: PaymentsAdminService) {}

  @Get()
  async list(@Query() query: ListPaymentsQueryDto) {
    const payments = await this.admin.list(query.status, query.limit ?? 50);
    return { items: payments.map(toAdminView) };
  }

  /** Records a refund made by hand in the provider's dashboard. */
  @Post(':id/refunds')
  @HttpCode(HttpStatus.OK)
  async recordRefund(@Param('id') id: string, @Body() dto: RecordRefundDto) {
    return toAdminView(await this.admin.recordRefund(id, dto));
  }

  /** Completes a payment after checking the provider's dashboard. */
  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  async complete(@Param('id') id: string, @Body() dto: CompletePaymentDto) {
    return toAdminView(await this.admin.complete(id, dto.note));
  }
}
