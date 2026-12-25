import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { resolve } from 'path';
import { AdminKeyGuard } from '../../common/guards/admin-key.guard';
import { ParseObjectIdPipe } from '../ciro-fuel/pipes/parse-object-id.pipe';
import {
  BanDto,
  ReportDecisionDto,
  ReportsQueryDto,
} from './dto/admin-reports.dto';
import { ModerationService } from './moderation.service';
import { REPORT_FILES_DIR } from './report-files';

/** The routes of docs/moderation.md. Only with the `x-admin-key` header. */
@UseGuards(AdminKeyGuard)
@Controller('admin')
export class ModerationAdminController {
  constructor(private readonly moderation: ModerationService) {}

  @Get('reports')
  list(@Query() query: ReportsQueryDto) {
    return this.moderation.list(query);
  }

  @Get('reports/:id/file')
  async file(
    @Param('id', ParseObjectIdPipe) id: string,
    @Res() res: Response,
  ): Promise<void> {
    const name = await this.moderation.fileNameOf(id);
    res.download(name, name, { root: resolve(REPORT_FILES_DIR) });
  }

  @Post('reports/:id/decision')
  @HttpCode(200)
  async decide(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: ReportDecisionDto,
  ) {
    await this.moderation.decide(id, dto.decision, dto.note);
    return { closed: true };
  }

  @Put('users/:id/ban')
  async ban(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() { reason }: BanDto,
  ) {
    await this.moderation.ban(id, reason);
    return { banned: true };
  }

  @Delete('users/:id/ban')
  async unban(@Param('id', ParseObjectIdPipe) id: string) {
    await this.moderation.unban(id);
    return { banned: false };
  }
}
