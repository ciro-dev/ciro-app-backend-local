import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { UsersModule } from '../users/users.module';
import { JwtStrategy } from './strategies/jwt.strategy';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuthSession, AuthSessionSchema } from './schemas/auth-session.schema';
import { AuthSessionsRepository } from './auth-sessions.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';
import {
  FamilyLink,
  FamilyLinkSchema,
} from '../family-core/schemas/family-link.schema';
import { SmsModule } from '../../common/sms/sms.module';
import { ChatRoom, ChatRoomSchema } from '../chat/schemas/chat-room.schema';

@Module({
  imports: [
    UsersModule,
    PassportModule,
    NotificationsModule,
    SmsModule,
    // 026: registers the schemas it needs directly. It must NOT import
    // FamilyCoreModule (FamilyCore → Chat → Auth would be a module cycle).
    // ChatRoom likewise (Chat → Auth): phone-number change moves group
    // admin rights, which are stored by phone number.
    MongooseModule.forFeature([
      { name: AuthSession.name, schema: AuthSessionSchema },
      { name: FamilyLink.name, schema: FamilyLinkSchema },
      { name: ChatRoom.name, schema: ChatRoomSchema },
    ]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET') || 'default-secret',
        // Dynamic expiration will be handled per token in service, but we can set a fallback
        signOptions: { expiresIn: '15m' },
      }),
      inject: [ConfigService],
    }),
    ConfigModule,
  ],
  // WsSessionsService lives here, not in ChatModule, so AuthService can end a
  // session's sockets without a module cycle (ChatModule imports AuthModule).
  providers: [
    AuthService,
    JwtStrategy,
    AuthSessionsRepository,
    WsSessionsService,
  ],
  controllers: [AuthController],
  exports: [AuthService, JwtModule, AuthSessionsRepository, WsSessionsService],
})
export class AuthModule {}
