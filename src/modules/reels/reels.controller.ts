import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Logger,
  Param,
  Post,
  Query,
  Request,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { parseIdempotencyKey } from '../../common/decorators/idempotency-key.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  requireRealPicture,
  storedFileName,
} from '../../common/files/upload-options';
import { ReelsService } from './reels.service';
import {
  remuxFaststart,
  videoContainerOf,
  videoDurationSeconds,
  type VideoContainer,
} from './reel-video';
import {
  CommentsQueryDto,
  FeedQueryDto,
  FollowingUsersQueryDto,
} from './dto/feed-query.dto';
import { CreateCommentDto } from './dto/create-comment.dto';
import { CreateReelDto } from './dto/create-reel.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { ReportDto } from '../moderation/dto/report.dto';
import type { AuthedRequest } from '../../common/types/authed-request';

const REELS_UPLOAD_DIR = './uploads/reels';
// FR-060: 100 MB Multer cap (higher than the chat/status 20 MB cap — video).
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
// FR-060a: the content check takes only videos under 60 seconds
// (sightengine.provider.ts). The app stops at 59.
const MAX_DURATION_SECONDS = 60;

type UploadFiles = {
  video?: Express.Multer.File[];
  thumbnail?: Express.Multer.File[];
};

@UseGuards(JwtAuthGuard)
@Controller('api/reels')
export class ReelsController {
  private readonly logger = new Logger(ReelsController.name);

  constructor(private readonly reelsService: ReelsService) {}

  // NOTE: static routes (liked/saved/search) MUST stay above the `:id`
  // routes below — NestJS matches in declaration order, and `:id` would
  // otherwise swallow these paths (e.g. GET /api/reels/liked -> getReel('liked')).

  @Get('liked')
  getLiked(@Request() req: AuthedRequest, @Query() query: FeedQueryDto) {
    return this.reelsService.getLiked(req.user.userId, query);
  }

  @Get('saved')
  getSaved(@Request() req: AuthedRequest, @Query() query: FeedQueryDto) {
    return this.reelsService.getSaved(req.user.userId, query);
  }

  // v6: public Reposts profile tab — `?userId=` selects whose reposts (defaults
  // to the caller). Static route, same ordering rule as liked/saved above.
  @Get('reposted')
  getReposted(@Request() req: AuthedRequest, @Query() query: FeedQueryDto) {
    return this.reelsService.getReposted(req.user.userId, query);
  }

  @Get('search')
  searchReels(@Request() req: AuthedRequest, @Query() query: SearchQueryDto) {
    return this.reelsService.searchReels(req.user.userId, query);
  }

  // v4 (FR-075): Following tab — static route, same ordering rule as
  // liked/saved/search above.
  @Get('following')
  getFollowingFeed(
    @Request() req: AuthedRequest,
    @Query() query: FeedQueryDto,
  ) {
    return this.reelsService.getFollowingFeed(req.user.userId, query);
  }

  // v5 (FR-084): followed-users list for the mention-suggestion overlay —
  // static route, same ordering rule as liked/saved/search/following above.
  @Get('me/following')
  getFollowingUsers(
    @Request() req: AuthedRequest,
    @Query() query: FollowingUsersQueryDto,
  ) {
    return this.reelsService.getFollowingUsers(req.user.userId, query);
  }

  @Get()
  getFeed(@Request() req: AuthedRequest, @Query() query: FeedQueryDto) {
    return this.reelsService.getFeed(req.user.userId, query);
  }

  // v3 (FR-060): upload a new reel — video (required, ≤60s) + optional
  // thumbnail + description. Created as `pending_moderation`; the upload
  // response never waits on the moderation verdict (FR-062).
  // `Idempotency-Key` is optional, because older apps do not send it. The app
  // repeats an upload with the same key when the first answer was lost.
  @Post()
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'video', maxCount: 1 },
        { name: 'thumbnail', maxCount: 1 },
      ],
      {
        storage: diskStorage({
          destination: (_req, file, cb) => {
            const sub = file.fieldname === 'thumbnail' ? 'thumbs' : 'videos';
            const dir = `${REELS_UPLOAD_DIR}/${sub}`;
            mkdirSync(dir, { recursive: true });
            cb(null, dir);
          },
          filename: (_req, file, cb) => cb(null, storedFileName(file)),
        }),
        limits: { fileSize: MAX_VIDEO_BYTES },
        fileFilter: (_req, file, cb) => {
          const allowed =
            file.fieldname === 'thumbnail'
              ? /^image\/(jpeg|png)$/
              : /^video\/(mp4|quicktime|webm)$/;
          if (allowed.test(file.mimetype)) {
            cb(null, true);
          } else {
            cb(
              new BadRequestException(
                `Unsupported file type: ${file.mimetype}`,
              ),
              false,
            );
          }
        },
      },
    ),
  )
  async uploadReel(
    @Request() req: AuthedRequest,
    @Body() dto: CreateReelDto,
    @UploadedFiles() files: UploadFiles,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const videoFile = files.video?.[0];
    const thumbnailFile = files.thumbnail?.[0];
    if (!videoFile) {
      await this.cleanupFiles([thumbnailFile]);
      throw new BadRequestException('A video file is required');
    }

    let container: VideoContainer;
    let uploadKey: string | undefined;
    try {
      if (idempotencyKey) uploadKey = parseIdempotencyKey(idempotencyKey);
      container = await this.checkVideo(videoFile.path);
      if (thumbnailFile) await requireRealPicture(thumbnailFile);
    } catch (err) {
      // FR-060: no partial/phantom reel on any upload failure.
      await this.cleanupFiles([videoFile, thumbnailFile]);
      throw err;
    }

    // Defense-in-depth for playback latency: guarantee the served MP4 has its
    // moov atom at the front (+faststart) even if the client skipped its own
    // normalize pass. Best-effort — falls back to the original file on failure.
    const videoFilename = await remuxFaststart(videoFile.path, container).catch(
      (err: Error) => {
        this.logger.warn(
          `faststart remux failed for ${videoFile.path}: ${err.message} — serving original`,
        );
        return videoFile.filename;
      },
    );

    const { reel, created } = await this.reelsService.createReel({
      creatorId: req.user.userId,
      videoUrl: `/uploads/reels/videos/${videoFilename}`,
      thumbnailUrl: thumbnailFile
        ? `/uploads/reels/thumbs/${thumbnailFile.filename}`
        : '',
      description: dto.description ?? '',
      uploadKey,
    });
    if (!created) {
      // The first upload has its own files.
      await this.cleanupFiles([
        { path: join(dirname(videoFile.path), videoFilename) },
        thumbnailFile,
      ]);
    }
    return reel;
  }

  @Delete(':id')
  deleteReel(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.deleteReel(id, req.user.userId);
  }

  @Get(':id')
  getReel(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.getReel(id, req.user.userId);
  }

  @Post(':id/like')
  toggleLike(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.toggleLike(id, req.user.userId);
  }

  @Get(':id/comments')
  getComments(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: CommentsQueryDto,
  ) {
    return this.reelsService.getComments(id, req.user.userId, query);
  }

  @Post(':id/comments')
  addComment(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: CreateCommentDto,
  ) {
    return this.reelsService.addComment(id, req.user.userId, dto.text);
  }

  @Post(':id/share')
  recordShare(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.recordShare(id, req.user.userId);
  }

  @Post(':id/view')
  recordView(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.recordView(id, req.user.userId);
  }

  @Post(':id/save')
  toggleSave(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.toggleSave(id, req.user.userId);
  }

  // v4 (FR-068/FR-069): report a reel (preset reason or 'other' + custom text).
  @Post(':id/report')
  reportReel(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: ReportDto,
  ) {
    return this.reelsService.reportReel(id, req.user.userId, dto);
  }

  // v4 (FR-073): explicit repost/un-repost — not a toggle (separate verbs).
  @Post(':id/repost')
  repostReel(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.repostReel(id, req.user.userId);
  }

  @Delete(':id/repost')
  unrepostReel(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.reelsService.unrepostReel(id, req.user.userId);
  }

  // v6: everyone who reposted this reel — the reposters bottom sheet.
  @Get(':id/reposters')
  getReposters(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: FeedQueryDto,
  ) {
    return this.reelsService.getReposters(req.user.userId, id, query);
  }

  /**
   * FR-060a: server-side duration enforcement (never trust the client alone).
   * Also refuses a file that is not really a video.
   */
  private async checkVideo(videoPath: string): Promise<VideoContainer> {
    const container = await videoContainerOf(videoPath);
    if (!container) {
      throw new BadRequestException('This file is not a supported video');
    }
    const durationSeconds = await videoDurationSeconds(videoPath, container);
    if (durationSeconds === undefined) {
      throw new BadRequestException('Could not read the video duration');
    }
    if (durationSeconds >= MAX_DURATION_SECONDS) {
      throw new BadRequestException(
        `The video must be shorter than ${MAX_DURATION_SECONDS} seconds`,
      );
    }
    return container;
  }

  private async cleanupFiles(
    files: (Pick<Express.Multer.File, 'path'> | undefined)[],
  ): Promise<void> {
    for (const file of files) {
      if (!file) continue;
      try {
        await unlink(file.path);
      } catch {
        // Best-effort — a missing file must never block the error response.
      }
    }
  }
}
