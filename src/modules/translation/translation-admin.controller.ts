import {
  Body,
  Controller,
  Logger,
  NotFoundException,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import { TRANSLATION_SERVICE } from '../subscriptions/subscription-services';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { UsersService } from '../users/users.service';
import { AddCreditsDto } from './dto/add-credits.dto';
import { TranslationCreditsService } from './services/translation-credits.service';

/** [SUPER ADMIN] Gives a user translation minutes, such as for a test or a complaint. */
@Controller('admin/translation')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
export class TranslationAdminController {
  private readonly logger = new Logger(TranslationAdminController.name);

  constructor(
    private readonly users: UsersService,
    private readonly subscriptions: SubscriptionsService,
    private readonly credits: TranslationCreditsService,
  ) {}

  /** Every call adds the seconds again. */
  @Post('credits')
  async addCredits(@Body() dto: AddCreditsDto, @Req() req: AuthedRequest) {
    const { userId, seconds } = dto;
    if (!(await this.users.exists(userId))) {
      throw new NotFoundException('User not found');
    }
    await this.subscriptions.grant({
      userId,
      service: TRANSLATION_SERVICE,
      units: seconds,
      reason: 'admin',
      idempotencyKey: `admin:${randomUUID()}`,
    });
    this.logger.log(`Admin ${req.user.userId} gave ${seconds}s to ${userId}`);
    return {
      userId,
      addedSeconds: seconds,
      remainingSeconds: await this.credits.remainingSeconds(userId),
    };
  }
}
