import {
  Body,
  Controller,
  HttpCode,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import { CreateReportDto } from './dto/report.dto';
import { ModerationService } from './moderation.service';

@UseGuards(JwtAuthGuard)
@Controller('reports')
export class ModerationController {
  constructor(private readonly moderation: ModerationService) {}

  /** Reports a user, message, status, comment or group to the staff. */
  @Post()
  @HttpCode(200)
  report(@Request() req: AuthedRequest, @Body() dto: CreateReportDto) {
    return this.moderation.report(req.user.userId, dto);
  }
}
