import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import { AiServicesAdminService } from './ai-services-admin.service';
import {
  AiServiceHistoryQueryDto,
  CheckAiServiceDto,
  UpdateAiServiceDto,
} from './dto/ai-services.dto';

/**
 * [SUPER ADMIN] Changes the model behind an AI service without a deploy. The
 * shared admin key does not open these routes.
 */
@Controller('admin/ai-services')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
export class AiServicesController {
  constructor(private readonly admin: AiServicesAdminService) {}

  @Get()
  async list() {
    return { items: await this.admin.list() };
  }

  /** Saves only an option that passes a live check. */
  @Patch(':service')
  update(
    @Param('service') service: string,
    @Body() dto: UpdateAiServiceDto,
    @Req() req: AuthedRequest,
  ) {
    return this.admin.update(service, dto, req.user.userId);
  }

  /** Tests an option without saving it. */
  @Post(':service/check')
  @HttpCode(HttpStatus.OK)
  check(@Param('service') service: string, @Body() dto: CheckAiServiceDto) {
    return this.admin.check(service, dto.option);
  }

  @Get(':service/history')
  async history(
    @Param('service') service: string,
    @Query() query: AiServiceHistoryQueryDto,
  ) {
    return { items: await this.admin.history(service, query.limit ?? 50) };
  }
}
