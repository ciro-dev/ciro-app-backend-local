import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import {
  StoreAccountToken,
  StoreAccountTokenDocument,
} from './schemas/store-account-token.schema';

/** Tries when two first payments of one user make a token at once. */
const CREATE_TRIES = 3;

@Injectable()
export class StoreAccountTokensRepository {
  constructor(
    @InjectModel(StoreAccountToken.name)
    private readonly model: Model<StoreAccountTokenDocument>,
  ) {}

  /** The user's token, made on first use. It never changes. */
  async tokenFor(userId: string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        const record = await this.model
          .findOneAndUpdate(
            { userId: new Types.ObjectId(userId) },
            { $setOnInsert: { token: randomUUID() } },
            { upsert: true, returnDocument: 'after' },
          )
          .lean<StoreAccountToken>()
          .exec();
        return record.token;
      } catch (error) {
        // The other call made the token: the next read finds it.
        const duplicate = (error as { code?: number }).code === 11000;
        if (!duplicate || attempt >= CREATE_TRIES) throw error;
      }
    }
  }

  /** The ID of the user the token belongs to, or null. */
  async userIdFor(token: string): Promise<string | null> {
    const record = await this.model
      .findOne({ token: token.toLowerCase() })
      .lean<StoreAccountToken>()
      .exec();
    return record ? record.userId.toHexString() : null;
  }
}
