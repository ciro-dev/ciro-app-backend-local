import { ConfigModule, ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import type { Model, Types } from 'mongoose';
import { mongoUri } from '../config/mongo-uri';
import {
  AuthSession,
  AuthSessionDocument,
  AuthSessionSchema,
} from '../modules/auth/schemas/auth-session.schema';
import {
  User,
  UserDocument,
  UserSchema,
} from '../modules/users/schemas/user.schema';

/**
 * One-off clean-up for a database that was used while `POST /auth/register`
 * existed (release review S2). That route made an account for any phone
 * number without an SMS code, so whoever called it may still be logged in to
 * the account of the number's real owner.
 *
 * For every account that has a password, this ends all of its logins and
 * removes the password. The owner logs in again with an SMS code. Nothing
 * else changes. It is safe to run again. Run it on the server, with the
 * server's own environment:
 *
 *   node dist/scripts/remove-passwords.js            only counts
 *   node dist/scripts/remove-passwords.js --apply    changes the database
 */
export async function removePasswords(
  users: Pick<Model<UserDocument>, 'find' | 'updateMany'>,
  sessions: Pick<Model<AuthSessionDocument>, 'updateMany'>,
  apply: boolean,
): Promise<string> {
  const found = await users
    .find({ password: { $exists: true } }, { _id: 1 })
    .lean<{ _id: Types.ObjectId }[]>()
    .exec();
  const ids = found.map((user) => user._id);
  if (!apply) {
    return `${ids.length} account(s) have a password. Run again with --apply to remove them.`;
  }

  // The logins first: if this stops halfway, the password still marks the
  // accounts that a second run has to finish.
  const ended = await sessions
    .updateMany(
      { userId: { $in: ids }, status: 'active' },
      {
        $set: {
          status: 'revoked',
          revokedReason: 'logout',
          revokedAt: new Date(),
        },
      },
    )
    .exec();
  await users
    .updateMany(
      { _id: { $in: ids } },
      { $unset: { password: 1, refreshToken: 1 } },
    )
    .exec();
  return `Removed ${ids.length} password(s) and ended ${ended.modifiedCount} login(s)`;
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    MongooseModule.forRootAsync({
      useFactory: (config: ConfigService) => ({
        uri: mongoUri(config),
      }),
      inject: [ConfigService],
    }),
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: AuthSession.name, schema: AuthSessionSchema },
    ]),
  ],
})
class RemovePasswordsModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(
    RemovePasswordsModule,
    { logger: ['error', 'warn'] },
  );
  try {
    console.log(
      await removePasswords(
        app.get<Model<UserDocument>>(getModelToken(User.name)),
        app.get<Model<AuthSessionDocument>>(getModelToken(AuthSession.name)),
        process.argv.includes('--apply'),
      ),
    );
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
