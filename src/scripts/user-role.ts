import { ConfigModule, ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { mongoUri } from '../config/mongo-uri';
import {
  User,
  UserDocument,
  UserRole,
  UserSchema,
} from '../modules/users/schemas/user.schema';

/**
 * Grants or removes the super admin role. No API route can do this. Run it on
 * the server, with the server's own environment:
 *
 *   node dist/scripts/user-role.js grant +9665XXXXXXXX
 *   node dist/scripts/user-role.js remove +9665XXXXXXXX
 */
const ROLES: Record<string, UserRole> = {
  grant: UserRole.SUPER_ADMIN,
  remove: UserRole.USER,
};

/** Returns what was done. Throws when it was refused. */
export async function setUserRole(
  users: Pick<Model<UserDocument>, 'findOneAndUpdate'>,
  smsProvider: string | undefined,
  action: string | undefined,
  phoneNumber: string | undefined,
): Promise<string> {
  const role = action && Object.hasOwn(ROLES, action) ? ROLES[action] : null;
  if (!role || !phoneNumber) {
    throw new Error('Usage: user-role.js <grant|remove> <phone number>');
  }
    // ADMIN_WITHOUT_SMS allows it on the dev server only.
  const devAdmin =
    process.env.NODE_ENV === 'staging' &&
    process.env.ADMIN_WITHOUT_SMS === 'true';
  if (
    !devAdmin &&
    role === UserRole.SUPER_ADMIN &&
    (smsProvider ?? 'none') === 'none'
  ) {
    throw new Error(
      'Refused: SMS_PROVIDER is none, so every login code here is 123456 and anyone could log in as this user',
    );
  }
  const user = await users
    .findOneAndUpdate({ phoneNumber }, { $set: { role } })
    .exec();
  if (!user) throw new Error(`No user has the phone number ${phoneNumber}`);
  return `User ${String(user._id)} now has the role ${role}`;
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
    MongooseModule.forFeature([{ name: User.name, schema: UserSchema }]),
  ],
})
class UserRoleModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(UserRoleModule, {
    logger: ['error', 'warn'],
  });
  try {
    const [action, phoneNumber] = process.argv.slice(2);
    console.log(
      await setUserRole(
        app.get<Model<UserDocument>>(getModelToken(User.name)),
        app.get(ConfigService).get<string>('SMS_PROVIDER'),
        action,
        phoneNumber,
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
