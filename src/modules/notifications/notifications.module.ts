import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { DeviceToken, DeviceTokenSchema } from './device-token.schema';
import { DeviceTokensRepository } from './device-tokens.repository';
import { PushService } from './push.service';
import { ApnsClient } from './apns.client';
import { CallPushService } from './call-push.service';
import { UserSettingsModule } from '../users/settings/user-settings.module';

@Module({
  imports: [
    ConfigModule,
    // The user's push switches (PushService.isPushEnabled).
    UserSettingsModule,
    MongooseModule.forFeature([
      { name: DeviceToken.name, schema: DeviceTokenSchema },
    ]),
  ],
  providers: [DeviceTokensRepository, PushService, ApnsClient, CallPushService],
  exports: [PushService, DeviceTokensRepository, CallPushService],
})
export class NotificationsModule {}
