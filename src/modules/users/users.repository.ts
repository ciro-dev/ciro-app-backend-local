import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository';
import { blockedEitherWay } from './blocks';
import { DELETED_USER_NAME, deletedPhoneNumber } from './deleted-user';
import { User, UserDocument, UserRole } from './schemas/user.schema';
import {
  Status,
  StatusDocument,
  StatusPrivacy,
} from '../status/schemas/status.schema';

/** Profile fields the user may change through `PUT /users/me`. */
export type EditableProfileFields = Partial<
  Pick<User, 'name' | 'bio' | 'avatarUrl' | 'email' | 'language'>
>;

/** User sub-documents edited through their own `/users/me/...` routes. */
export type SettingsField = 'privacy' | 'notificationSettings';

/** A settings sub-document from a lean read; possibly partial or missing. */
function settingsOf<K extends SettingsField>(
  user: object,
  field: K,
): Partial<User[K]> | undefined {
  return (user as Partial<Pick<User, K>>)[field];
}

/** Fields of the caller's own profile (`GET`/`PUT /users/me`). */
const OWN_PROFILE_PROJECTION =
  '_id name phoneNumber email avatarUrl ciroId ciroIdChangedAt bio language ' +
  'followersCount followingCount totalLikes isPhoneVerified isOnline ' +
  'isGhostMode isSharingLocation createdAt updatedAt';

@Injectable()
export class UsersRepository extends BaseRepository<UserDocument> {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Status.name)
    private readonly statusModel: Model<StatusDocument>,
  ) {
    super(userModel);
  }

  /** Creates the user and runs `andThen` in one transaction: both, or neither. */
  async createWith(
    data: Partial<User>,
    andThen: (user: UserDocument, session: ClientSession) => Promise<unknown>,
  ): Promise<UserDocument> {
    let user!: UserDocument;
    await this.userModel.db.transaction(async (session) => {
      user = new this.userModel(data);
      await user.save({ session });
      await andThen(user, session);
    });
    return user;
  }

  /** The user, or null when there is none or they deleted their account. */
  async findById(
    id: string,
    session?: ClientSession,
  ): Promise<UserDocument | null> {
    return this.userModel
      .findOne({ _id: id, deletedAt: null })
      .session(session ?? null)
      .exec();
  }

  async findByPhoneNumber(phoneNumber: string): Promise<UserDocument | null> {
    return this.findOne({ phoneNumber, deletedAt: null });
  }

  /** Whether the user deleted their account. */
  async isDeleted(id: string, session?: ClientSession): Promise<boolean> {
    const deleted = await this.userModel
      .exists({ _id: id, deletedAt: { $ne: null } })
      .session(session ?? null)
      .exec();
    return deleted !== null;
  }

  /**
   * Account deletion: replaces everything personal in the document and marks
   * it deleted. Safe to repeat: the first `deletedAt` stays, and anything a
   * late request wrote in between is removed again.
   */
  async anonymize(
    id: string,
    now: Date,
    session?: ClientSession,
  ): Promise<void> {
    await this.userModel
      .updateOne(
        { _id: id },
        {
          $set: {
            name: DELETED_USER_NAME,
            phoneNumber: deletedPhoneNumber(id),
            avatarUrl: '',
            bio: '',
            followersCount: 0,
            followingCount: 0,
            totalLikes: 0,
            isPhoneVerified: false,
            role: UserRole.USER,
            isOnline: false,
            isSharingLocation: false,
            blockedUsers: [],
            syncedContacts: [],
            defaultStatusAudience: [],
          },
          $unset: {
            ciroId: 1,
            ciroIdChangedAt: 1,
            email: 1,
            password: 1,
            fcmToken: 1,
            refreshToken: 1,
            location: 1,
            locationUpdatedAt: 1,
            privacy: 1,
            notificationSettings: 1,
            language: 1,
          },
          $min: { deletedAt: now },
        },
        { session },
      )
      .exec();
  }

  /** Whether nobody may use the account any more: it is deleted or banned. */
  async isClosed(id: string): Promise<boolean> {
    const closed = await this.userModel
      .exists({
        _id: id,
        $or: [{ deletedAt: { $ne: null } }, { bannedAt: { $ne: null } }],
      })
      .exec();
    return closed !== null;
  }

  /**
   * Bans a user for [reason], or ends the ban with null. Returns whether the
   * user exists. The caller also ends the user's logins.
   */
  async setBan(id: string, reason: string | null): Promise<boolean> {
    const { matchedCount } = await this.userModel
      .updateOne(
        { _id: id, deletedAt: null },
        reason === null
          ? { $unset: { bannedAt: 1, banReason: 1 } }
          : {
              $set: { bannedAt: new Date(), banReason: reason },
              $unset: { refreshToken: 1 },
            },
      )
      .exec();
    return matchedCount > 0;
  }

  /**
   * Takes away the name, picture and text a person chose for their profile.
   * Returns the picture, so that the caller can delete the file.
   */
  async clearProfile(id: string, name: string): Promise<string | undefined> {
    const before = await this.userModel
      .findOneAndUpdate(
        { _id: id, deletedAt: null },
        { $set: { name, bio: '', avatarUrl: '' } },
        { returnDocument: 'before' },
      )
      .select('avatarUrl')
      .lean()
      .exec();
    return before?.avatarUrl;
  }

  /** Whether one of the two has blocked the other, or is banned. */
  async isBlockedBetween(userA: string, userB: string): Promise<boolean> {
    const blocked = await this.userModel
      .exists({
        $or: [
          { _id: userA, blockedUsers: userB },
          { _id: userB, blockedUsers: userA },
          { _id: { $in: [userA, userB] }, bannedAt: { $exists: true } },
        ],
      })
      .exec();
    return blocked !== null;
  }

  /** Everyone [userId] blocked, everyone who blocked them, and the banned. */
  async findBlockedEitherWay(userId: string): Promise<Set<string>> {
    return blockedEitherWay(this.userModel, userId);
  }

  /** Removes the user from every other user's block and audience lists. */
  async removeFromOthersLists(id: string): Promise<void> {
    const userId = new Types.ObjectId(id);
    await this.userModel
      .updateMany(
        { blockedUsers: userId },
        { $pull: { blockedUsers: userId } },
        { timestamps: false },
      )
      .exec();
    await this.userModel
      .updateMany(
        { defaultStatusAudience: userId },
        { $pull: { defaultStatusAudience: userId } },
        { timestamps: false },
      )
      .exec();
  }

  /** What staff see of the people in a report. */
  async findForStaff(ids: Types.ObjectId[]) {
    return this.userModel
      .find({ _id: { $in: ids } })
      .select('_id name ciroId bannedAt')
      .lean()
      .exec();
  }

  /**
   * Find all registered users whose phoneNumber is in the provided array,
   * without banned ones.
   * SECURITY: Only safe public fields are projected — password, refreshToken,
   * email, fcmToken, and subscription details are never returned.
   */
  async findByPhoneNumbers(
    phoneNumbers: string[],
  ): Promise<Partial<UserDocument>[]> {
    return this.userModel
      .find({ phoneNumber: { $in: phoneNumbers }, bannedAt: null })
      .select('_id name phoneNumber avatarUrl isOnline updatedAt')
      .lean()
      .exec();
  }

  /**
   * The caller's own profile for `GET /users/me`.
   * SECURITY: secrets and internal lists are never projected: password,
   * refreshToken, fcmToken, syncedContacts, blockedUsers and
   * defaultStatusAudience stay out.
   */
  async findProfileById(id: string) {
    return this.userModel
      .findOne({ _id: id, deletedAt: null })
      .select(OWN_PROFILE_PROJECTION)
      .lean()
      .exec();
  }

  /**
   * `PUT /users/me`: applies `set` and returns the updated own profile
   * (same projection as `findProfileById`), or null if the user is gone.
   */
  async updateProfile(id: string, set: EditableProfileFields) {
    return this.userModel
      .findByIdAndUpdate(
        id,
        { $set: set },
        { returnDocument: 'after', runValidators: true },
      )
      .select(OWN_PROFILE_PROJECTION)
      .lean()
      .exec();
  }

  /** `GET /users/ciro-id/:ciroId`: public profile fields only. */
  async findByCiroId(ciroId: string) {
    return this.userModel
      .findOne({ ciroId })
      .select('_id name ciroId avatarUrl bio')
      .lean()
      .exec();
  }

  /**
   * `PUT /users/me/ciro-id`: sets a new `ciroId` and returns the updated own
   * profile, or null if the user is gone or last changed it after
   * `changedBefore`. The limit is part of the filter, so two simultaneous
   * requests cannot both pass. A taken ciroId surfaces as a Mongo
   * duplicate-key error (code 11000).
   */
  async changeCiroId(
    id: string,
    ciroId: string,
    changedBefore: Date,
    now: Date,
  ) {
    return this.userModel
      .findOneAndUpdate(
        {
          _id: id,
          $or: [
            { ciroIdChangedAt: { $exists: false } },
            { ciroIdChangedAt: { $lte: changedBefore } },
          ],
        },
        { $set: { ciroId, ciroIdChangedAt: now } },
        { returnDocument: 'after', runValidators: true },
      )
      .select(OWN_PROFILE_PROJECTION)
      .lean()
      .exec();
  }

  /**
   * `POST /users/me/avatar`: stores the new avatar path and returns the
   * previous `avatarUrl`, or null if the user is gone. `UsersService.setAvatar`
   * uses it to delete the old file on the server; the app never deletes files.
   */
  async replaceAvatarUrl(
    id: string,
    avatarUrl: string,
  ): Promise<{ previousAvatarUrl: string } | null> {
    const before = await this.userModel
      .findByIdAndUpdate(
        id,
        { $set: { avatarUrl } },
        { returnDocument: 'before' },
      )
      .select('avatarUrl')
      .lean()
      .exec();
    return before ? { previousAvatarUrl: before.avatarUrl ?? '' } : null;
  }

  /**
   * Reads one settings sub-document (`privacy` or `notificationSettings`).
   * Lean reads skip schema defaults, so older users may get `undefined` or a
   * partial object here: the service fills in the defaults.
   */
  async findSettings<K extends SettingsField>(
    id: string,
    field: K,
  ): Promise<{ value: Partial<User[K]> | undefined } | null> {
    const user = await this.userModel.findById(id).select(field).lean().exec();
    return user ? { value: settingsOf(user, field) } : null;
  }

  /**
   * Sets only the given keys of a settings sub-document (dotted `$set`, so
   * keys not sent keep their value) and returns the stored sub-document, or
   * null if the user is gone.
   */
  async updateSettings<K extends SettingsField>(
    id: string,
    field: K,
    values: Partial<User[K]>,
  ): Promise<{ value: Partial<User[K]> | undefined } | null> {
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      set[`${field}.${key}`] = value;
    }
    const user = await this.userModel
      .findByIdAndUpdate(
        id,
        { $set: set },
        { returnDocument: 'after', runValidators: true },
      )
      .select(field)
      .lean()
      .exec();
    return user ? { value: settingsOf(user, field) } : null;
  }

  /**
   * Phone-number change: sets the new number (verified) and returns the
   * updated document, or null if the user is gone. A number another account
   * holds surfaces as a duplicate-key error (code 11000).
   */
  async updatePhoneNumber(
    id: string,
    phoneNumber: string,
  ): Promise<UserDocument | null> {
    return this.userModel
      .findByIdAndUpdate(
        id,
        { $set: { phoneNumber, isPhoneVerified: true } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  async exists(id: string): Promise<{ _id: Types.ObjectId } | null> {
    return this.userModel.exists({ _id: id, deletedAt: null });
  }

  /** The user's current role, for guards. `null` when there is no such user. */
  async findRole(userId: string): Promise<UserRole | null> {
    const user = await this.userModel
      .findById(userId)
      .select('+role')
      .lean()
      .exec();
    return user ? (user.role ?? UserRole.USER) : null;
  }

  /** Lean lookup of multiple users by id, with the fields the map feature needs. */
  async findManyByIds(ids: string[]) {
    return this.userModel
      .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
      .select(
        '_id name phoneNumber ciroId avatarUrl isOnline location locationUpdatedAt isGhostMode isSharingLocation',
      )
      .lean()
      .exec();
  }

  /** The phone numbers of the last contact sync of [userId]. */
  async findSyncedContacts(userId: string): Promise<string[]> {
    const user = await this.userModel
      .findById(userId)
      .select('syncedContacts')
      .lean()
      .exec();
    return user?.syncedContacts ?? [];
  }

  /**
   * Returns the `_id`s of users who are mutual contacts of `userId`:
   * users whose `phoneNumber` is in `userId`'s `syncedContacts` AND who in
   * turn have `userId`'s `phoneNumber` in their own `syncedContacts`.
   */
  async findMutualContactIds(userId: string): Promise<Types.ObjectId[]> {
    const user = await this.userModel
      .findById(userId)
      .select('phoneNumber syncedContacts')
      .lean()
      .exec();
    if (!user || !user.syncedContacts?.length) return [];

    const mutuals = await this.userModel
      .find({
        _id: { $ne: new Types.ObjectId(userId) },
        phoneNumber: { $in: user.syncedContacts },
        syncedContacts: user.phoneNumber,
      })
      .select('_id')
      .lean()
      .exec();

    return mutuals.map((m) => m._id);
  }

  /**
   * The people who may see the exact location of [userId], and whose exact
   * location [userId] may see: mutual contacts, minus everyone in a block with
   * them. Sharing a chat is not enough, because anyone can open a chat with
   * anyone.
   */
  async findLocationPeerIds(userId: string): Promise<string[]> {
    const [mutuals, blocked] = await Promise.all([
      this.findMutualContactIds(userId),
      this.findBlockedEitherWay(userId),
    ]);
    return mutuals.map(String).filter((id) => !blocked.has(id));
  }

  /**
   * 018-snap-map-realtime: `allowedUserIds` scopes results to the caller's
   * location peers (SC-001/008) — never return strangers regardless of
   * distance. Ghost-mode users and locations stale beyond the 24h freshness
   * window (R5) are excluded.
   */
  async getNearbyUsers(
    userId: string,
    lng: number,
    lat: number,
    maxDistanceKm: number,
    allowedUserIds: string[],
  ) {
    if (!allowedUserIds.length) return [];
    const maxDistanceMeters = maxDistanceKm * 1000;
    const staleBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const users = await this.userModel
      .find({
        _id: {
          $ne: userId,
          $in: allowedUserIds.map((id) => new Types.ObjectId(id)),
        },
        isGhostMode: { $ne: true },
        isSharingLocation: true,
        locationUpdatedAt: { $gte: staleBefore },
        location: {
          $nearSphere: {
            $geometry: {
              type: 'Point',
              coordinates: [lng, lat],
            },
            $maxDistance: maxDistanceMeters,
          },
        },
      })
      .select(
        '_id name phoneNumber ciroId avatarUrl location isOnline locationUpdatedAt',
      )
      .lean()
      .exec();

    if (!users.length) return users;

    // 014-status-feature-integration (T051): flag users with an active
    // 'showOnMap' status so the map UI can surface a status indicator.
    const activeStatuses = await this.statusModel
      .find({
        authorId: { $in: users.map((u) => u._id) },
        privacy: StatusPrivacy.SHOW_ON_MAP,
        expiresAt: { $gt: new Date() },
      })
      .select('authorId')
      .lean()
      .exec();
    const authorsWithStatus = new Set(
      activeStatuses.map((s) => s.authorId.toString()),
    );

    return users.map((u) => ({
      ...u,
      hasActiveStatus: authorsWithStatus.has(u._id.toString()),
    }));
  }
}
