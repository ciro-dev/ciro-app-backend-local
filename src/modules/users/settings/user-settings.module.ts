import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { User, UserSchema } from '../schemas/user.schema';
import { UserSettingsReader } from './user-settings.reader';

/**
 * Applies users' privacy and notification settings. Depends only on the
 * `User` model, so chat, map, status, reels and notifications can import it
 * without module cycles.
 */
@Module({
  imports: [
    MongooseModule.forFeature([{ name: User.name, schema: UserSchema }]),
  ],
  providers: [UserSettingsReader],
  exports: [UserSettingsReader],
})
export class UserSettingsModule {}
