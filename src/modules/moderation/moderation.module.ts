import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { ReelsModule } from '../reels/reels.module';
import { StatusModule } from '../status/status.module';
import { UsersModule } from '../users/users.module';
import { ModerationAdminController } from './moderation-admin.controller';
import { ModerationController } from './moderation.controller';
import { ModerationService } from './moderation.service';
import { ReportsModule } from './reports.module';

@Module({
  imports: [
    ReportsModule,
    AuthModule,
    UsersModule,
    ChatModule,
    StatusModule,
    ReelsModule,
  ],
  controllers: [ModerationController, ModerationAdminController],
  providers: [ModerationService],
})
export class ModerationModule {}
