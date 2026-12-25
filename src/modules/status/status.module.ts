import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Status, StatusSchema } from './schemas/status.schema';
import { StatusController } from './status.controller';
import { StatusService } from './status.service';
import { StatusRepository } from './status.repository';
import { StatusFilesCleanupService } from './status-files-cleanup.service';
import { ChatModule } from '../chat/chat.module';
import { UsersModule } from '../users/users.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    MongooseModule.forFeature([{ name: Status.name, schema: StatusSchema }]),
    forwardRef(() => ChatModule),
    UsersModule,
    NotificationsModule,
  ],
  controllers: [StatusController],
  providers: [StatusService, StatusRepository, StatusFilesCleanupService],
  // Account deletion removes a user's statuses through the repository.
  exports: [StatusService, StatusRepository],
})
export class StatusModule {}
