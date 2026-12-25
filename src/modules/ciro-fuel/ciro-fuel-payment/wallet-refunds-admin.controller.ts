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
import { AdminKeyGuard } from '../../../common/guards/admin-key.guard';
import {
  ListWalletRefundsQueryDto,
  RecordBankTransferDto,
} from './dto/wallet-refunds.dto';
import { toAdminWalletRefundView } from './wallet-refund.views';
import { WalletRefundsService } from './wallet-refunds.service';

/**
 * [ADMIN] Users who asked for their whole wallet balance back. Guarded by the
 * admin key only, like /admin/payments, so no user token can reach it.
 *
 * A line of kind `card` is refunded in the payment provider's dashboard and
 * recorded with POST /admin/payments/:id/refunds, as any other refund.
 */
@Controller('admin/wallet-refunds')
@UseGuards(AdminKeyGuard)
export class WalletRefundsAdminController {
  constructor(private readonly refunds: WalletRefundsService) {}

  @Get()
  async list(@Query() query: ListWalletRefundsQueryDto) {
    const requests = await this.refunds.list(query.status, query.limit ?? 50);
    return { items: requests.map(toAdminWalletRefundView) };
  }

  /** Call before the first refund: the user can no longer cancel after it. */
  @Post(':id/start')
  @HttpCode(HttpStatus.OK)
  async start(@Param('id') id: string) {
    return toAdminWalletRefundView(await this.refunds.start(id));
  }

  /** Records a bank transfer that was already made. */
  @Post(':id/bank-transfer')
  @HttpCode(HttpStatus.OK)
  async recordBankTransfer(
    @Param('id') id: string,
    @Body() dto: RecordBankTransferDto,
  ) {
    return toAdminWalletRefundView(
      await this.refunds.recordBankTransfer(id, dto),
    );
  }
}
