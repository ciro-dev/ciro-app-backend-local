import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { User, UserSchema } from './schemas/user.schema';
import { Status, StatusSchema } from '../status/schemas/status.schema';
import { UsersService } from './users.service';
import { UsersRepository } from './users.repository';
import { UsersController } from './users.controller';
import { PhoneLookupLimit } from './phone-lookup-limit.service';
import { UserSettingsModule } from './settings/user-settings.module';
import { RedisModule } from '../redis/redis.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

@Module({
  imports: [
    // Re-exported: modules importing UsersModule get UserSettingsReader.
    UserSettingsModule,
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Status.name, schema: StatusSchema },
    ]),
    // GET /users/me shows the translation balance.
    SubscriptionsModule,
    RedisModule,
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        secret: configService.getOrThrow<string>('JWT_SECRET'),
        signOptions: { expiresIn: '15m' },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [UsersController],
  providers: [UsersService, UsersRepository, PhoneLookupLimit],
  exports: [
    UsersService,
    UsersRepository,
    UserSettingsModule,
    PhoneLookupLimit,
  ],
})
export class UsersModule {}
