import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { AdminKeyGuard } from '../../common/guards/admin-key.guard';
import { AccountDeletionService } from './account-deletion.service';
import {
  ConfirmDeletionForUserDto,
  DeletionForUserDto,
} from './dto/deletion-for-user.dto';

/**
 * For people who ask by email, because they no longer have the app or cannot
 * log in. The code goes to the number of the account, so nobody can have the
 * account of somebody else deleted. See docs/moderation.md. Only with the
 * `x-admin-key` header.
 */
@UseGuards(AdminKeyGuard)
@Controller('admin/account-deletions')
export class AccountDeletionAdminController {
  constructor(private readonly deletion: AccountDeletionService) {}

  @HttpCode(200)
  @Post('send-otp')
  async sendOtp(@Body() { phoneNumber }: DeletionForUserDto) {
    return this.deletion.sendOtp(await this.deletion.ownerOf(phoneNumber));
  }

  /** Deletes the account. It cannot be undone. */
  @HttpCode(200)
  @Post('confirm')
  async confirm(@Body() { phoneNumber, code }: ConfirmDeletionForUserDto) {
    await this.deletion.confirm(await this.deletion.ownerOf(phoneNumber), code);
    return { deleted: true };
  }
}
