import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository';
import { UsersRepository } from '../users/users.repository';
import { Status, StatusDocument, StatusPrivacy } from './schemas/status.schema';
import { removeStatusFile } from './status-media';

@Injectable()
export class StatusRepository extends BaseRepository<StatusDocument> {
  constructor(
    @InjectModel(Status.name)
    private readonly statusModel: Model<StatusDocument>,
    private readonly usersRepository: UsersRepository,
  ) {
    super(statusModel);
  }

  async findByClientStatusId(
    clientStatusId: string,
  ): Promise<StatusDocument | null> {
    return this.findOne({ clientStatusId });
  }

  /** Returns the status only if it has not yet expired (FR-008/SC-002). */
  async findActiveById(statusId: string): Promise<StatusDocument | null> {
    // Non-ObjectId ids (e.g. a client-side UUID) can't match any status;
    // return null so callers 404 instead of Mongoose throwing a CastError (500).
    if (!/^[0-9a-f]{24}$/i.test(statusId)) return null;
    return this.statusModel
      .findOne({ _id: statusId, expiresAt: { $gt: new Date() } })
      .exec();
  }

  async findFeedForUser(userId: string): Promise<StatusDocument[]> {
    const mutualContactIds =
      await this.usersRepository.findMutualContactIds(userId);
    const userObjectId = new Types.ObjectId(userId);

    return this.statusModel
      .find({
        expiresAt: { $gt: new Date() },
        $or: [
          { authorId: userObjectId },
          {
            privacy: { $in: [StatusPrivacy.PUBLIC, StatusPrivacy.SHOW_ON_MAP] },
            authorId: { $in: mutualContactIds },
          },
          { privacy: StatusPrivacy.PRIVATE, audience: userObjectId },
        ],
      })
      .sort({ createdAt: -1 })
      .populate('authorId', 'name avatarUrl')
      .exec();
  }

  async findViewersByStatusId(
    statusId: string,
  ): Promise<StatusDocument | null> {
    return this.statusModel
      .findOne({ _id: statusId, expiresAt: { $gt: new Date() } })
      .populate('views.userId', 'name avatarUrl')
      .exec();
  }

  async findReactionsByStatusId(
    statusId: string,
  ): Promise<StatusDocument | null> {
    return this.statusModel
      .findOne({ _id: statusId, expiresAt: { $gt: new Date() } })
      .populate('reactions.userId', 'name avatarUrl')
      .exec();
  }

  /**
   * Adds a view if this user hasn't viewed before (first `viewedAt` wins,
   * mirrors `MessagesRepository.markRead`'s `$addToSet`). Returns the updated
   * document if a new view was added, or `null` if the user had already
   * viewed this status.
   */
  async upsertView(
    statusId: string,
    userId: string,
    viewedAt: Date,
  ): Promise<StatusDocument | null> {
    return this.statusModel
      .findOneAndUpdate(
        {
          _id: statusId,
          'views.userId': { $ne: new Types.ObjectId(userId) },
        },
        { $push: { views: { userId: new Types.ObjectId(userId), viewedAt } } },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /**
   * Replaces the caller's prior reaction (if any) on this status, or adds a
   * new one.
   */
  async upsertReaction(
    statusId: string,
    userId: string,
    reaction: string,
    createdAt: Date,
  ): Promise<StatusDocument | null> {
    const userObjectId = new Types.ObjectId(userId);

    const updated = await this.statusModel
      .findOneAndUpdate(
        { _id: statusId, 'reactions.userId': userObjectId },
        {
          $set: {
            'reactions.$.reaction': reaction,
            'reactions.$.createdAt': createdAt,
          },
        },
        { returnDocument: 'after' },
      )
      .exec();

    if (updated) return updated;

    return this.statusModel
      .findOneAndUpdate(
        { _id: statusId },
        {
          $push: { reactions: { userId: userObjectId, reaction, createdAt } },
        },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /** For staff. A status that is already gone is fine. */
  async deleteById(id: string): Promise<void> {
    const status = await this.statusModel
      .findById(id)
      .select('mediaUrl')
      .lean()
      .exec();
    if (status) await this.deleteWithFile(status);
  }

  private async deleteWithFile(
    status: Pick<StatusDocument, '_id' | 'mediaUrl'>,
  ): Promise<void> {
    // The file first: once the status is gone, a retry could not find it.
    await removeStatusFile(status.mediaUrl);
    await this.statusModel.deleteOne({ _id: status._id }).exec();
  }

  /**
   * For a deleted account: deletes the user's statuses with their files, and
   * takes the user out of the views, reactions and audience of everyone
   * else's. Safe to repeat.
   */
  async deleteAllOfUser(userId: string): Promise<void> {
    const id = new Types.ObjectId(userId);
    const own = await this.statusModel
      .find({ authorId: id })
      .select('mediaUrl')
      .lean()
      .exec();
    for (const status of own) await this.deleteWithFile(status);
    await this.statusModel
      .updateMany(
        {
          $or: [
            { 'views.userId': id },
            { 'reactions.userId': id },
            { audience: id },
          ],
        },
        {
          $pull: {
            views: { userId: id },
            reactions: { userId: id },
            audience: id,
          },
        },
        { timestamps: false },
      )
      .exec();
  }

  /** Validates that every entry in `audience` is one of the author's mutual contacts. */
  isAudienceSubsetOfMutualContacts(
    audience: string[],
    mutualContactIds: Types.ObjectId[],
  ): boolean {
    const mutualSet = new Set(mutualContactIds.map((id) => id.toString()));
    return audience.every((id) => mutualSet.has(id));
  }
}
