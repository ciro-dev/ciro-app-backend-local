import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import {
  AccountDeletion,
  AccountDeletionDocument,
} from './schemas/account-deletion.schema';

export interface NewAccountDeletion {
  userId: string;
  phoneNumber: string;
  avatarUrl?: string;
  deletedAt: Date;
}

@Injectable()
export class AccountDeletionsRepository {
  constructor(
    @InjectModel(AccountDeletion.name)
    private readonly model: Model<AccountDeletionDocument>,
  ) {}

  async create(
    { userId, ...fields }: NewAccountDeletion,
    session: ClientSession,
  ): Promise<void> {
    await this.model.create([{ user: new Types.ObjectId(userId), ...fields }], {
      session,
    });
  }

  /** The user's deletion, or null when there is none or it is cleaned up. */
  findUnfinished(userId: string): Promise<AccountDeletionDocument | null> {
    return this.model.findOne(unfinished(userId)).exec();
  }

  /** Oldest first. */
  listUnfinished(limit: number): Promise<AccountDeletionDocument[]> {
    return this.model
      .find({ cleanedAt: null })
      .sort({ deletedAt: 1 })
      .limit(limit)
      .exec();
  }

  async markStepDone(userId: string, step: string): Promise<void> {
    await this.model
      .updateOne(unfinished(userId), { $addToSet: { doneSteps: step } })
      .exec();
  }

  async saveError(userId: string, lastError: string): Promise<void> {
    await this.model
      .updateOne(unfinished(userId), { $set: { lastError } })
      .exec();
  }

  /** The cleanup is done: erases the personal values that were left. */
  async finish(userId: string, now: Date): Promise<void> {
    await this.model
      .updateOne(unfinished(userId), {
        $set: { cleanedAt: now },
        $unset: { phoneNumber: 1, avatarUrl: 1, lastError: 1 },
      })
      .exec();
  }

  /**
   * Whether staff should be told now: false when they were told after
   * [notSince]. Only one caller gets true.
   */
  async claimAlert(
    userId: string,
    now: Date,
    notSince: Date,
  ): Promise<boolean> {
    const { modifiedCount } = await this.model
      .updateOne(
        {
          ...unfinished(userId),
          $or: [{ alertedAt: null }, { alertedAt: { $lte: notSince } }],
        },
        { $set: { alertedAt: now } },
      )
      .exec();
    return modifiedCount === 1;
  }
}

const unfinished = (userId: string) => ({
  user: new Types.ObjectId(userId),
  cleanedAt: null,
});
