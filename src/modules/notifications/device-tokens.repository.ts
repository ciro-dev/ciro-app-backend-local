import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  DevicePlatform,
  DeviceToken,
  DeviceTokenDocument,
  PushLocale,
} from './device-token.schema';

@Injectable()
export class DeviceTokensRepository {
  constructor(
    @InjectModel(DeviceToken.name)
    private readonly model: Model<DeviceTokenDocument>,
  ) {}

  /**
   * Links the phone behind [token] to [userId], and to nobody else: the person
   * who used this phone before must not get their notifications here.
   */
  async upsertToken(
    userId: string,
    token: string,
    platform: DevicePlatform,
    locale: PushLocale = 'ar',
  ): Promise<void> {
    await this.model
      .deleteMany({ token, userId: { $ne: new Types.ObjectId(userId) } })
      .exec();
    await this.model
      .findOneAndUpdate(
        { userId: new Types.ObjectId(userId), token },
        {
          $set: {
            platform,
            locale,
            userId: new Types.ObjectId(userId),
            token,
          },
        },
        { upsert: true },
      )
      .exec();
  }

  async getTokens(userId: string): Promise<DeviceTokenDocument[]> {
    return this.model.find({ userId: new Types.ObjectId(userId) }).exec();
  }

  async deleteAllTokensForUser(userId: string): Promise<void> {
    await this.model.deleteMany({ userId: new Types.ObjectId(userId) }).exec();
  }

  /** 026 (R8): revoking a watch session removes that user's `apns-watch` tokens. */
  async deleteByUserAndPlatform(
    userId: string,
    platform: DevicePlatform,
  ): Promise<void> {
    await this.model
      .deleteMany({ userId: new Types.ObjectId(userId), platform })
      .exec();
  }

  /**
   * Phone logout: removes this phone's push token, but only if it is
   * registered to [userId] (the device may since be used by another account).
   */
  async deleteTokenForUser(userId: string, token: string): Promise<void> {
    await this.model
      .deleteMany({ userId: new Types.ObjectId(userId), token })
      .exec();
  }

  /** Apple or Firebase says that the app is no longer on this phone. */
  async deleteToken(token: string): Promise<void> {
    await this.model.deleteMany({ token }).exec();
  }
}
