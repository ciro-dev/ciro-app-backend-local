import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  NotificationSettings,
  PrivacyAudience,
  PrivacySettings,
  User,
  UserDocument,
} from '../schemas/user.schema';
import { blockedEitherWay } from '../blocks';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_PRIVACY,
} from './user-settings.defaults';

/** What one viewer may see of one profile owner. */
export interface ProfileVisibility {
  /** `avatarUrl`. */
  profilePhoto: boolean;
  /** `bio`. */
  about: boolean;
  /** `isOnline` and last-seen times. */
  lastSeen: boolean;
  /** The owner's statuses. */
  status: boolean;
}

export const FULLY_VISIBLE: ProfileVisibility = {
  profilePhoto: true,
  about: true,
  lastSeen: true,
  status: true,
};

/** Between two people when one of them blocked the other. */
const NOTHING_VISIBLE: ProfileVisibility = {
  profilePhoto: false,
  about: false,
  lastSeen: false,
  status: false,
};

/** A push kind, matching a switch in `notificationSettings`. */
export type PushCategory = keyof NotificationSettings;

type PrivacyField = keyof PrivacySettings;
const PRIVACY_FIELDS: PrivacyField[] = [
  'profilePhoto',
  'about',
  'lastSeen',
  'status',
];

/**
 * Applies the privacy and notification settings the user saves through
 * `/users/me/privacy` and `/users/me/notification-settings`.
 *
 * "contacts" means the viewer's phone number is in the owner's synced
 * address book (`syncedContacts`), like WhatsApp's "My contacts". An owner
 * always sees their own profile. Unknown owners (deleted accounts, bad ids)
 * are treated with the default settings. When one person blocked the other,
 * neither sees anything of the other, whatever the settings say.
 *
 * Reads the `User` model directly so any module can use it without
 * importing UsersModule (and its dependencies).
 */
@Injectable()
export class UserSettingsReader {
  private readonly logger = new Logger(UserSettingsReader.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  /**
   * What [viewerId] may see of each owner in [ownerIds]. Every requested id
   * is in the result. At most five indexed queries, whatever the count.
   */
  async visibilityFor(
    viewerId: string,
    ownerIds: string[],
  ): Promise<Map<string, ProfileVisibility>> {
    const result = new Map<string, ProfileVisibility>();
    const others = [...new Set(ownerIds.filter(Boolean))].filter(
      (id) => id !== viewerId,
    );
    for (const id of ownerIds)
      if (id === viewerId) result.set(id, FULLY_VISIBLE);
    if (others.length === 0) return result;

    const [privacyById, blocked] = await Promise.all([
      this.privacyOf(others),
      this.blockedEitherWay(viewerId),
    ]);
    const needsContactCheck = others.filter(
      (id) =>
        !blocked.has(id) &&
        PRIVACY_FIELDS.some(
          (f) => privacyById.get(id)![f] === PrivacyAudience.CONTACTS,
        ),
    );
    const contactOf = await this.ownersWithViewerAsContact(
      viewerId,
      needsContactCheck,
    );

    for (const id of others) {
      if (blocked.has(id)) {
        result.set(id, NOTHING_VISIBLE);
        continue;
      }
      const privacy = privacyById.get(id)!;
      const isContact = contactOf.has(id);
      const allowed = (f: PrivacyField) =>
        privacy[f] === PrivacyAudience.EVERYONE ||
        (privacy[f] === PrivacyAudience.CONTACTS && isContact);
      result.set(id, {
        profilePhoto: allowed('profilePhoto'),
        about: allowed('about'),
        lastSeen: allowed('lastSeen'),
        status: allowed('status'),
      });
    }
    return result;
  }

  /** What [viewerId] may see of one owner. */
  async visibilityOf(
    viewerId: string,
    ownerId: string,
  ): Promise<ProfileVisibility> {
    return (
      (await this.visibilityFor(viewerId, [ownerId])).get(ownerId) ??
      FULLY_VISIBLE
    );
  }

  /**
   * For a message sent to an audience the server cannot list (a broadcast to
   * every socket): only what each owner shows to `everyone`.
   */
  async publicVisibilityFor(
    ownerIds: string[],
  ): Promise<Map<string, ProfileVisibility>> {
    const privacyById = await this.privacyOf([...new Set(ownerIds)]);
    const result = new Map<string, ProfileVisibility>();
    for (const [id, p] of privacyById) {
      result.set(id, {
        profilePhoto: p.profilePhoto === PrivacyAudience.EVERYONE,
        about: p.about === PrivacyAudience.EVERYONE,
        lastSeen: p.lastSeen === PrivacyAudience.EVERYONE,
        status: p.status === PrivacyAudience.EVERYONE,
      });
    }
    return result;
  }

  /**
   * The reverse of [visibilityFor]: what each of [viewerIds] may see of one
   * owner. Used when the owner's content goes out to many people (status
   * fan-out). Every requested id is in the result.
   */
  async visibilityToViewers(
    ownerId: string,
    viewerIds: string[],
  ): Promise<Map<string, ProfileVisibility>> {
    const result = new Map<string, ProfileVisibility>();
    const others = [...new Set(viewerIds.filter(Boolean))].filter(
      (id) => id !== ownerId,
    );
    for (const id of viewerIds)
      if (id === ownerId) result.set(id, FULLY_VISIBLE);
    if (others.length === 0) return result;

    const [privacyById, blocked] = await Promise.all([
      this.privacyOf([ownerId]),
      this.blockedEitherWay(ownerId),
    ]);
    const privacy = privacyById.get(ownerId)!;
    const contacts = PRIVACY_FIELDS.some(
      (f) => privacy[f] === PrivacyAudience.CONTACTS,
    )
      ? await this.contactIdsAmong(ownerId, others)
      : new Set<string>();

    for (const id of others) {
      if (blocked.has(id)) {
        result.set(id, NOTHING_VISIBLE);
        continue;
      }
      const allowed = (f: PrivacyField) =>
        privacy[f] === PrivacyAudience.EVERYONE ||
        (privacy[f] === PrivacyAudience.CONTACTS && contacts.has(id));
      result.set(id, {
        profilePhoto: allowed('profilePhoto'),
        about: allowed('about'),
        lastSeen: allowed('lastSeen'),
        status: allowed('status'),
      });
    }
    return result;
  }

  /** Everyone [userId] blocked and everyone who blocked them. */
  async blockedEitherWay(userId: string): Promise<Set<string>> {
    if (!Types.ObjectId.isValid(userId)) return new Set();
    return blockedEitherWay(this.userModel, userId);
  }

  /** Each owner's saved choice for one privacy field (default if unset). */
  async audiencesOf(
    ownerIds: string[],
    field: PrivacyField,
  ): Promise<Map<string, PrivacyAudience>> {
    const privacyById = await this.privacyOf([...new Set(ownerIds)]);
    return new Map([...privacyById].map(([id, p]) => [id, p[field]]));
  }

  /** The owner's saved choice for one privacy field (default if unset). */
  async audienceOf(
    ownerId: string,
    field: PrivacyField,
  ): Promise<PrivacyAudience> {
    return (await this.privacyOf([ownerId])).get(ownerId)![field];
  }

  /**
   * Which of [candidateIds] have a phone number in [ownerId]'s address book,
   * i.e. count as the owner's contacts.
   */
  async contactIdsAmong(
    ownerId: string,
    candidateIds: string[],
  ): Promise<Set<string>> {
    const ids = toObjectIds(candidateIds);
    const ownerObjectId = toObjectIds([ownerId])[0];
    if (ids.length === 0 || !ownerObjectId) return new Set();
    const owner = await this.userModel
      .findById(ownerObjectId)
      .select('syncedContacts')
      .lean()
      .exec();
    const phones = owner?.syncedContacts ?? [];
    if (phones.length === 0) return new Set();
    const contacts = await this.userModel
      .find({ _id: { $in: ids }, phoneNumber: { $in: phones } })
      .select('_id')
      .lean()
      .exec();
    return new Set(contacts.map((c) => c._id.toString()));
  }

  /**
   * Whether [userId] wants pushes of [category]. Fails open (true) when the
   * settings cannot be read: a lost preference read must not drop pushes.
   */
  async pushEnabled(userId: string, category: PushCategory): Promise<boolean> {
    const id = toObjectIds([userId])[0];
    if (!id) return true;
    try {
      const user = await this.userModel
        .findById(id)
        .select('notificationSettings')
        .lean()
        .exec();
      const settings = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        ...(user?.notificationSettings ?? {}),
      };
      return settings[category] !== false;
    } catch (err) {
      this.logger.warn(
        `pushEnabled(${userId}, ${category}) read failed, sending anyway: ${(err as Error).message}`,
      );
      return true;
    }
  }

  private async privacyOf(
    ownerIds: string[],
  ): Promise<Map<string, PrivacySettings>> {
    const ids = toObjectIds(ownerIds);
    const docs = ids.length
      ? await this.userModel
          .find({ _id: { $in: ids } })
          .select('privacy')
          .lean()
          .exec()
      : [];
    const found = new Map(
      docs.map((d) => [
        d._id.toString(),
        { ...DEFAULT_PRIVACY, ...(d.privacy ?? {}) } as PrivacySettings,
      ]),
    );
    const result = new Map<string, PrivacySettings>();
    for (const id of ownerIds) {
      result.set(id, found.get(id) ?? DEFAULT_PRIVACY);
    }
    return result;
  }

  /** Owners (of [ownerIds]) whose address book holds [viewerId]'s number. */
  private async ownersWithViewerAsContact(
    viewerId: string,
    ownerIds: string[],
  ): Promise<Set<string>> {
    const ids = toObjectIds(ownerIds);
    const viewerObjectId = toObjectIds([viewerId])[0];
    if (ids.length === 0 || !viewerObjectId) return new Set();
    const viewer = await this.userModel
      .findById(viewerObjectId)
      .select('phoneNumber')
      .lean()
      .exec();
    if (!viewer?.phoneNumber) return new Set();
    // Uses the `syncedContacts` multikey index.
    const owners = await this.userModel
      .find({ _id: { $in: ids }, syncedContacts: viewer.phoneNumber })
      .select('_id')
      .lean()
      .exec();
    return new Set(owners.map((o) => o._id.toString()));
  }
}

function toObjectIds(ids: string[]): Types.ObjectId[] {
  return ids
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
}

/**
 * Blanks the fields [visibility] hides on a user-shaped object, in place,
 * and returns it. Only touches the keys present: `avatarUrl`, `bio`,
 * `isOnline`, and any [lastSeenKeys] (removed).
 */
export function maskProfile<T extends object>(
  user: T,
  visibility: ProfileVisibility | undefined,
  lastSeenKeys: string[] = [],
): T {
  if (!visibility) return user;
  const u = user as Record<string, unknown>;
  if (!visibility.profilePhoto && 'avatarUrl' in u) u.avatarUrl = '';
  if (!visibility.about && 'bio' in u) u.bio = '';
  if (!visibility.lastSeen) {
    if ('isOnline' in u) u.isOnline = false;
    for (const key of lastSeenKeys) delete u[key];
  }
  return user;
}
