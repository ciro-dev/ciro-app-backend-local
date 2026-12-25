import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Body,
  Post,
  Request,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { existsSync } from 'fs';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  requireRealPicture,
  uploadOptions,
} from '../../common/files/upload-options';
import { StatusService } from './status.service';
import { CreateStatusDto } from './dto/create-status.dto';
import { ReactStatusDto } from './dto/react-status.dto';
import { ReplyStatusDto } from './dto/reply-status.dto';
import type { AuthedRequest } from '../../common/types/authed-request';
import { STATUS_UPLOAD_DIR, statusFilePath } from './status-media';

@UseGuards(JwtAuthGuard)
@Controller('status')
export class StatusController {
  constructor(private readonly statusService: StatusService) {}

  @Get('feed')
  async getFeed(@Request() req: AuthedRequest) {
    return this.statusService.getFeed(req.user.userId);
  }

  @Get('audience/default')
  async getDefaultAudience(@Request() req: AuthedRequest) {
    return this.statusService.getDefaultAudience(req.user.userId);
  }

  @Post('upload')
  @UseInterceptors(
    FileInterceptor(
      'file',
      uploadOptions({
        folder: STATUS_UPLOAD_DIR,
        types: /^(image|audio|video)\/.+$/,
        maxBytes: 20 * 1024 * 1024, // 20 MB hard cap
      }),
    ),
  )
  async uploadStatus(
    @Request() req: AuthedRequest,
    @Body() dto: CreateStatusDto,
    @Res({ passthrough: true }) res: Response,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (file) await requireRealPicture(file);
    const { status, isNew } = await this.statusService.createStatus(
      req.user.userId,
      dto,
      file,
    );
    res.status(isNew ? HttpStatus.CREATED : HttpStatus.OK);
    return status;
  }

  @Get(':id/viewers')
  async getViewers(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.statusService.getViewers(id, req.user.userId);
  }

  @Get(':id/reactions')
  async getReactions(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.statusService.getReactions(id, req.user.userId);
  }

  @Post(':id/react')
  @HttpCode(HttpStatus.OK)
  async react(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: ReactStatusDto,
  ) {
    return this.statusService.react(id, req.user.userId, dto);
  }

  @Post(':id/reply')
  @HttpCode(HttpStatus.CREATED)
  async reply(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: ReplyStatusDto,
  ) {
    return this.statusService.reply(id, req.user.userId, dto);
  }

  /**
   * The file comes from the stored status. The name in the address is only
   * there for the app's cache and is never used: it could hold `../`.
   */
  @Get('media/:statusId/:filename')
  async getMedia(
    @Request() req: AuthedRequest,
    @Param('statusId') statusId: string,
    @Res() res: Response,
  ) {
    const status = await this.statusService.getStatusForMediaAccess(
      statusId,
      req.user.userId,
    );

    const filePath = statusFilePath(status.mediaUrl);
    if (!filePath || !existsSync(filePath)) throw new NotFoundException();

    res.set({
      'Content-Type': status.mimeType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
    });
    res.sendFile(filePath);
  }
}
