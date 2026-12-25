import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BullModule } from '@nestjs/bullmq';
import { HttpModule } from '@nestjs/axios';
import { OpsAlertModule } from '../../common/ops-alert/ops-alert.module';
import { AiServicesModule } from '../ai-services/ai-services.module';
import { ReelsController } from './reels.controller';
import { ReelsUsersController } from './reels-users.controller';
import { ReelsRedirectController } from './reels-redirect.controller';
import { ReelsAdminController } from './reels-admin.controller';
import { AdminKeyGuard } from '../../common/guards/admin-key.guard';
import { ReelsService } from './reels.service';
import { ReelsDbRepository } from './reels-db.repository';
import { ReelsSeedService } from './reels-seed.service';
import { ReelsNotificationsService } from './reels-notifications.service';
import { REELS_REPOSITORY } from './reels.repository';
import { ReportsModule } from '../moderation/reports.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { UserSettingsModule } from '../users/settings/user-settings.module';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Reel, ReelSchema } from './schemas/reel.schema';
import {
  REELS_MODERATION_QUEUE,
  ReelsModerationProcessor,
} from './reels-moderation.processor';
import { ReelsModerationService } from './reels-moderation.service';
import { MODERATION_PROVIDER } from './moderation/moderation-provider';
import { RoutedModerationProvider } from './moderation/routed.provider';
import { StubModerationProvider } from './moderation/stub.provider';
import { SightengineModerationProvider } from './moderation/sightengine.provider';
import { ReelLike, ReelLikeSchema } from './schemas/reel-like.schema';
import { ReelSave, ReelSaveSchema } from './schemas/reel-save.schema';
import { ReelView, ReelViewSchema } from './schemas/reel-view.schema';
import { ReelShare, ReelShareSchema } from './schemas/reel-share.schema';
import { ReelComment, ReelCommentSchema } from './schemas/reel-comment.schema';
import { ReelReport, ReelReportSchema } from './schemas/reel-report.schema';
import { ReelRepost, ReelRepostSchema } from './schemas/reel-repost.schema';
import { Follow, FollowSchema } from './schemas/follow.schema';
import {
  NotificationEvent,
  NotificationEventSchema,
} from './schemas/notification-event.schema';

@Module({
  imports: [
    // Registering the existing `User` schema here too (alongside UsersModule)
    // is a standard, safe NestJS/Mongoose pattern — both modules bind to the
    // same underlying collection/model, keeping ReelsModule self-contained
    // for its own Mongo needs (mirrors the v1 mock store's self-containment).
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Reel.name, schema: ReelSchema },
      { name: ReelLike.name, schema: ReelLikeSchema },
      { name: ReelSave.name, schema: ReelSaveSchema },
      { name: ReelView.name, schema: ReelViewSchema },
      { name: ReelShare.name, schema: ReelShareSchema },
      { name: ReelComment.name, schema: ReelCommentSchema },
      { name: ReelReport.name, schema: ReelReportSchema },
      { name: ReelRepost.name, schema: ReelRepostSchema },
      { name: Follow.name, schema: FollowSchema },
      { name: NotificationEvent.name, schema: NotificationEventSchema },
    ]),
    NotificationsModule,
    ReportsModule,
    // Users' privacy settings: hides avatars/bios per viewer.
    UserSettingsModule,
    // v3: HTTP client for the Sightengine provider (video + text REST calls).
    HttpModule,
    AiServicesModule,
    OpsAlertModule,
    // v3 (R17): the moderation worker's queue. Connection is inherited from
    // the global `BullModule.forRootAsync` registration in app.module.ts.
    BullModule.registerQueue({
      name: REELS_MODERATION_QUEUE,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        // The job id is the reel id. While a finished job stays, the sweep
        // cannot add the reel again.
        removeOnComplete: true,
        removeOnFail: true,
      },
    }),
  ],
  controllers: [
    ReelsController,
    ReelsUsersController,
    ReelsRedirectController,
    ReelsAdminController,
  ],
  providers: [
    ReelsService,
    ReelsDbRepository,
    ReelsSeedService,
    ReelsNotificationsService,
    ReelsModerationService,
    ReelsModerationProcessor,
    AdminKeyGuard,
    { provide: REELS_REPOSITORY, useExisting: ReelsDbRepository },
    { provide: MODERATION_PROVIDER, useExisting: RoutedModerationProvider },
    RoutedModerationProvider,
    StubModerationProvider,
    SightengineModerationProvider,
  ],
  // Account deletion removes a user's reels and engagement.
  exports: [ReelsDbRepository],
})
export class ReelsModule {}
