import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import { toWalletRefundView } from '../ciro-fuel/ciro-fuel-payment/wallet-refund.views';
import { AccountDeletionService } from './account-deletion.service';
import { ConfirmAccountDeletionDto } from './dto/confirm-account-deletion.dto';

/**
 * 10 requests a minute per user and route: limits SMS cost. Counts by user,
 * so JwtAuthGuard must run before ThrottlerGuard. Wrong codes have their own
 * limit, see AuthService.useAccountDeletionOtp.
 */
const DELETION_OTP_LIMIT = {
  default: {
    limit: 10,
    ttl: 60_000,
    getTracker: (req: Record<string, any>) =>
      (req as AuthedRequest).user.userId,
  },
};

/** The caller deletes their own account, from their phone (400 on a watch). */
@Controller('users/me/deletion')
export class AccountDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  /** What stops the deletion, and what is lost with it. */
  @UseGuards(JwtAuthGuard)
  @Get()
  async state(@Request() req: AuthedRequest) {
    const { blockers, balanceHalalas, refund, translationSeconds } =
      await this.deletion.state(req.user);
    return {
      message: 'Account deletion state retrieved.',
      data: {
        canDelete: blockers.length === 0,
        blockers,
        balanceHalalas,
        currency: 'SAR',
        refund: refund && toWalletRefundView(refund),
        willLose: { translationSeconds },
      },
    };
  }

  /**
   * Requests a refund of the whole wallet balance. The money is held at once
   * and cannot be spent. A repeat returns the open request. 409
   * `ACCOUNT_DELETION_BLOCKED` or `WALLET_EMPTY`.
   */
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Post('refund')
  async requestRefund(@Request() req: AuthedRequest) {
    const request = await this.deletion.requestRefund(req.user);
    return { message: 'Refund requested.', data: toWalletRefundView(request) };
  }

  /**
   * Cancels the refund and returns the money to the wallet. 409
   * `REFUND_ALREADY_STARTED` once staff work on it.
   */
  @UseGuards(JwtAuthGuard)
  @Delete('refund')
  async cancelRefund(@Request() req: AuthedRequest) {
    const request = await this.deletion.cancelRefund(req.user);
    return { message: 'Refund cancelled.', data: toWalletRefundView(request) };
  }

  /** Texts a code to the account's own number. */
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle(DELETION_OTP_LIMIT)
  @HttpCode(HttpStatus.OK)
  @Post('send-otp')
  sendOtp(@Request() req: AuthedRequest) {
    return this.deletion.sendOtp(req.user);
  }

  /** Deletes the account. It cannot be undone. */
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle(DELETION_OTP_LIMIT)
  @HttpCode(HttpStatus.OK)
  @Post('confirm')
  async confirm(
    @Request() req: AuthedRequest,
    @Body() dto: ConfirmAccountDeletionDto,
  ) {
    await this.deletion.confirm(req.user, dto.code);
    return { message: 'Your account has been deleted.', data: null };
  }
}
