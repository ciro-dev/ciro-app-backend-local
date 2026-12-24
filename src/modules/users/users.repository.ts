import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository';
import {
  User,
  UserDocument,
  SubscriptionTier,
  SubscriptionStatus,
  UserRole,
} from './schemas/user.schema';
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
  'isGhostMode isSharingLocation ' +
  'subscription.tier subscription.status ' +
  'subscription.translationSecondsBalance subscription.expiresAt ' +
  'createdAt updatedAt';

@Injectable()
export class UsersRepository extends BaseRepository<UserDocument> {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Status.name)
    private readonly statusModel: Model<StatusDocument>,
  ) {
    super(userModel);
  }

  async findById(id: string): Promise<UserDocument | null> {
    return this.userModel.findById(id).exec();
  }

  async findByPhoneNumber(phoneNumber: string): Promise<UserDocument | null> {
    return this.findOne({ phoneNumber });
  }

  /**
   * Find all registered users whose phoneNumber is in the provided array.
   * SECURITY: Only safe public fields are projected — password, refreshToken,
   * email, fcmToken, and subscription details are never returned.
   */
  async findByPhoneNumbers(
    phoneNumbers: string[],
  ): Promise<Partial<UserDocument>[]> {
    return this.userModel
      .find({ phoneNumber: { $in: phoneNumbers } })
      .select('_id name phoneNumber avatarUrl isOnline updatedAt')
      .lean()
      .exec();
  }

  /**
   * The caller's own profile for `GET /users/me`.
   * SECURITY: secrets and internal lists are never projected: password,
   * refreshToken, fcmToken, subscription.paymentCustomerId, syncedContacts,
   * blockedUsers and defaultStatusAudience stay out.
   */
  async findProfileById(id: string) {
    return this.userModel
      .findById(id)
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

  /**
   * `GET /users/ciro-id/:ciroId`: public profile fields only. `blockedUsers`
   * is for the caller's block check and must not be returned to the client.
   */
  async findByCiroId(ciroId: string) {
    return this.userModel
      .findOne({ ciroId })
      .select('_id name ciroId avatarUrl bio blockedUsers')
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
    return this.userModel.exists({ _id: id });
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

  /** Lean read of the listener's authoritative translation balance, in seconds (FR-021). */
  async getTranslationBalanceSeconds(userId: string): Promise<number> {
    const user = await this.userModel
      .findById(userId)
      .select('subscription.translationSecondsBalance')
      .lean()
      .exec();
    return user?.subscription?.translationSecondsBalance ?? 0;
  }

  /** Lean read of the subscription fields backing `GET /translation/balance` (contracts/rest-endpoints.md). */
  async getTranslationSubscriptionInfo(userId: string): Promise<{
    translationSecondsBalance: number;
    tier: string;
    status: string;
  }> {
    const user = await this.userModel
      .findById(userId)
      .select(
        'subscription.translationSecondsBalance subscription.tier subscription.status',
      )
      .lean()
      .exec();
    return {
      translationSecondsBalance:
        user?.subscription?.translationSecondsBalance ?? 0,
      tier: user?.subscription?.tier ?? SubscriptionTier.FREE,
      status: user?.subscription?.status ?? SubscriptionStatus.ACTIVE,
    };
  }

  /**
   * Atomically decrements `subscription.translationSecondsBalance` by `seconds`,
   * clamped at 0 (FR-026). Uses `$inc` with a `>= seconds` guard so the decrement
   * never goes negative even under concurrent flushes (edge case: balance check race);
   * if the balance is insufficient for the full amount, it is clamped to exactly 0.
   */
  async decrementTranslationBalance(
    userId: string,
    seconds: number,
  ): Promise<number> {
    if (seconds <= 0) {
      return this.getTranslationBalanceSeconds(userId);
    }

    const decremented = await this.userModel
      .findOneAndUpdate(
        {
          _id: userId,
          'subscription.translationSecondsBalance': { $gte: seconds },
        },
        { $inc: { 'subscription.translationSecondsBalance': -seconds } },
        { returnDocument: 'after' },
      )
      .select('subscription.translationSecondsBalance')
      .lean()
      .exec();

    if (decremented) {
      return decremented.subscription.translationSecondsBalance;
    }

    const clamped = await this.userModel
      .findByIdAndUpdate(
        userId,
        { $set: { 'subscription.translationSecondsBalance': 0 } },
        { returnDocument: 'after' },
      )
      .select('subscription.translationSecondsBalance')
      .lean()
      .exec();

    return clamped?.subscription?.translationSecondsBalance ?? 0;
  }

  /** Lean lookup of multiple users by id, with the fields the map feature needs. */
  async findManyByIds(ids: string[]) {
    return this.userModel
      .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
      .select(
        '_id name phoneNumber avatarUrl isOnline location locationUpdatedAt isGhostMode isSharingLocation',
      )
      .lean()
      .exec();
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
   * 018-snap-map-realtime: `allowedUserIds` scopes results to the caller's
   * authorized set (SC-001/008) — never return strangers regardless of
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
        '_id name phoneNumber avatarUrl location isOnline locationUpdatedAt',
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
