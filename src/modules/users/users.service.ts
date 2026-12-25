import {
  Injectable,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  NotificationSettings,
  PrivacySettings,
  User,
  UserDocument,
} from './schemas/user.schema';
import type { Types } from 'mongoose';
import { EditableProfileFields, UsersRepository } from './users.repository';
import { PhoneLookupLimit } from './phone-lookup-limit.service';
import { UpdateMeDto } from './dto/update-me.dto';
import { UpdatePrivacyDto } from './dto/update-privacy.dto';
import { UpdateNotificationSettingsDto } from './dto/update-notification-settings.dto';
import { AVATAR_PUBLIC_PREFIX, removeAvatarFile } from './avatar-storage';
import { ciroIdChangeTooSoon, ciroIdTaken } from './ciro-id-errors';
import { generateCiroId } from './ciro-id.util';
import { profileCodeFor, profileLinkFor } from '../app-links/app-links.util';
import { TRANSLATION_SERVICE } from '../subscriptions/subscription-services';
import {
  SubscriptionsService,
  legacySubscriptionFields,
} from '../subscriptions/subscriptions.service';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_PRIVACY,
} from './settings/user-settings.defaults';
import {
  UserSettingsReader,
  maskProfile,
} from './settings/user-settings.reader';

/** The name `AuthService.verifyOtp` gives a new account. */
export const DEFAULT_USER_NAME = 'Ciro User';

/** What every new account gets, once: 60 minutes of translation. */
const WELCOME_TRANSLATION_SECONDS = 3600;

/** A user may change their `ciroId` once per this interval: 15 days. */
const CIRO_ID_CHANGE_INTERVAL_MS = 15 * 24 * 60 * 60 * 1000;

/**
 * Profile completion for the app's progress bar: 25% each for a chosen
 * name, an avatar, a bio and an email. Not the ciroId: every account gets
 * one when it is created. Identity verification and a bank account will
 * join these once those modules exist.
 */
export function profileCompletionPercentage(profile: {
  name?: string;
  avatarUrl?: string;
  bio?: string;
  email?: string;
}): number {
  const steps = [
    !!profile.name?.trim() && profile.name.trim() !== DEFAULT_USER_NAME,
    !!profile.avatarUrl,
    !!profile.bio?.trim(),
    !!profile.email,
  ];
  return Math.round((steps.filter(Boolean).length / steps.length) * 100);
}

/**
 * Adds the computed fields of the caller's own profile. `profileLink` is what
 * their QR code holds: it changes with the ciroId, and is absent while they
 * have none.
 */
function withComputedFields<
  T extends Parameters<typeof profileCompletionPercentage>[0] & {
    _id: Types.ObjectId;
    ciroId?: string;
  },
>(profile: T): T & { completionPercentage: number; profileLink?: string } {
  return {
    ...profile,
    completionPercentage: profileCompletionPercentage(profile),
    ...(profile.ciroId
      ? { profileLink: profileLinkFor(String(profile._id), profile.ciroId) }
      : {}),
  };
}

/** Drops `undefined`/`null` keys, so only fields the client sent are written. */
function definedOnly<T extends object>(dto: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(dto).filter(([, value]) => value != null),
  ) as Partial<T>;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly subscriptions: SubscriptionsService,
    private readonly phoneLookups: PhoneLookupLimit,
    // Optional for older test setups: without it nothing is masked.
    @Optional() private readonly settingsReader?: UserSettingsReader,
  ) {}

  /**
   * Creates an account, with a generated `ciroId` and its free translation
   * minutes (Task 9).
   */
  async create(createData: Partial<User>): Promise<UserDocument> {
    try {
      const existingUser = await this.usersRepository.findByPhoneNumber(
        createData.phoneNumber as string,
      );
      if (existingUser) {
        throw new ConflictException(
          'User with this phone number already exists',
        );
      }

      return await this.usersRepository.createWith(
        {
          ciroId: await this.newCiroId(createData.name ?? ''),
          ...createData,
        },
        ({ _id }, session) =>
          this.subscriptions.grant(
            {
              userId: _id,
              service: TRANSLATION_SERVICE,
              units: WELCOME_TRANSLATION_SECONDS,
              reason: 'welcome',
              idempotencyKey: `welcome:${_id.toString()}`,
            },
            session,
          ),
      );
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new InternalServerErrorException('Error creating user');
    }
  }

  /** A generated `ciroId` that no user has. The user can change it later. */
  private async newCiroId(name: string): Promise<string> {
    let ciroId = generateCiroId(name);
    while (await this.usersRepository.findByCiroId(ciroId)) {
      ciroId = generateCiroId(name);
    }
    return ciroId;
  }

  async findByPhoneNumber(phoneNumber: string): Promise<UserDocument | null> {
    return this.usersRepository.findByPhoneNumber(phoneNumber);
  }

  /** The same for a number that [userId] typed, which counts towards a limit (429). */
  async lookUpPhoneNumber(userId: string, phoneNumber: string) {
    await this.phoneLookups.count(userId, 1);
    return this.findByPhoneNumber(phoneNumber);
  }

  async findById(id: string): Promise<UserDocument | null> {
    return this.usersRepository.findById(id);
  }

  /** The other lookups leave the role out. */
  findRole(id: string) {
    return this.usersRepository.findRole(id);
  }

  /**
   * The own profile as `/users/me` returns it: the stored and computed
   * fields, and `subscription` filled from the translation balance in
   * the shape it had when it lived on `User` (Payment task 5).
   */
  private async ownProfile<T extends Parameters<typeof withComputedFields>[0]>(
    profile: T,
  ) {
    const balance = await this.subscriptions.getBalance(
      profile._id,
      TRANSLATION_SERVICE,
    );
    return {
      ...withComputedFields(profile),
      subscription: {
        ...legacySubscriptionFields(balance),
        translationSecondsBalance: balance.balanceUnits,
        ...(balance.expiresAt ? { expiresAt: balance.expiresAt } : {}),
      },
    };
  }

  /**
   * The caller's own profile (no secrets), with `completionPercentage`,
   * `profileLink` and `subscription`. 404 if the account no longer exists.
   */
  async getMe(userId: string) {
    const user = await this.usersRepository.findProfileById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.ownProfile(user);
  }

  /**
   * Updates the caller's own editable profile fields and returns the new
   * profile. Only fields present in `dto` change. 404 if the account no
   * longer exists.
   */
  async updateMe(userId: string, dto: UpdateMeDto) {
    const set: EditableProfileFields = {};
    if (dto.name != null) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('name must not be empty.');
      set.name = name;
    }
    if (dto.bio != null) set.bio = dto.bio.trim();
    if (dto.avatarUrl != null) {
      // Never an address of the user's choice. Another website would see who
      // opens the picture, and `setAvatar` deletes the file it points at,
      // which must not be another user's upload.
      if (
        dto.avatarUrl !== '' &&
        dto.avatarUrl !== (await this.getMe(userId)).avatarUrl
      ) {
        throw new BadRequestException(
          'avatarUrl must be empty or your current avatar. Use POST /users/me/avatar to upload a new one.',
        );
      }
      set.avatarUrl = dto.avatarUrl;
    }
    if (dto.email != null) set.email = dto.email.trim().toLowerCase();
    if (dto.language != null) set.language = dto.language;

    if (Object.keys(set).length === 0) return this.getMe(userId);

    const user = await this.usersRepository.updateProfile(userId, set);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.ownProfile(user);
  }

  /**
   * `PUT /users/me/ciro-id`: at most one change per 15 days. The first change
   * is allowed at once (also from a generated ciroId). Sending the current
   * ciroId changes nothing and does not start the 15 days. 409
   * `CIRO_ID_CHANGE_TOO_SOON` or `CIRO_ID_TAKEN`, 404 if the account no
   * longer exists.
   */
  async changeCiroId(userId: string, requestedCiroId: string) {
    const ciroId = requestedCiroId.toLowerCase();
    const current = await this.getMe(userId);
    if (current.ciroId === ciroId) return current;

    const now = new Date();
    const updated = await this.usersRepository
      .changeCiroId(
        userId,
        ciroId,
        new Date(now.getTime() - CIRO_ID_CHANGE_INTERVAL_MS),
        now,
      )
      .catch((error: unknown) => {
        if ((error as { code?: number })?.code === 11000) throw ciroIdTaken();
        throw error;
      });
    if (updated) return this.ownProfile(updated);

    // Refused by the 15-day filter, or the account was deleted meanwhile
    // (then getMe throws 404). Read again: a parallel request may have made
    // the change that blocks this one.
    const { ciroIdChangedAt } = await this.getMe(userId);
    throw ciroIdChangeTooSoon(
      new Date((ciroIdChangedAt ?? now).getTime() + CIRO_ID_CHANGE_INTERVAL_MS),
    );
  }

  /**
   * `GET /users/ciro-id/:ciroId`: another user's public profile, with their
   * photo and bio privacy settings applied. 404 if there is no such user,
   * either user blocked the other, or the user is banned.
   *
   * With `code` (`GET /users/ciro-id/:ciroId/:code`, a scanned profile link)
   * also 404 if the link was made for a previous owner of this ciroId.
   */
  async getByCiroId(viewerId: string, requestedCiroId: string, code?: string) {
    const ciroId = requestedCiroId.toLowerCase();
    const profile = await this.usersRepository.findByCiroId(ciroId);
    if (!profile) throw new NotFoundException('User not found');

    const ownerId = String(profile._id);
    if (code !== undefined && code !== profileCodeFor(ownerId, ciroId)) {
      throw new NotFoundException('User not found');
    }
    if (ownerId === viewerId) return profile;

    if (await this.usersRepository.isBlockedBetween(viewerId, ownerId)) {
      throw new NotFoundException('User not found');
    }

    if (!this.settingsReader) return profile;
    return maskProfile(
      profile,
      await this.settingsReader.visibilityOf(viewerId, ownerId),
    );
  }

  /**
   * `POST /users/me/avatar`: points `avatarUrl` at the uploaded file (already
   * saved by multer) and deletes the previous uploaded avatar. If the account
   * is gone, deletes the new file and throws 404.
   */
  async setAvatar(userId: string, fileName: string) {
    const avatarUrl = `${AVATAR_PUBLIC_PREFIX}${fileName}`;
    const replaced = await this.usersRepository
      .replaceAvatarUrl(userId, avatarUrl)
      .catch(async (error: unknown) => {
        await removeAvatarFile(avatarUrl);
        throw error;
      });
    if (!replaced) {
      await removeAvatarFile(avatarUrl);
      throw new NotFoundException('User not found');
    }
    await removeAvatarFile(replaced.previousAvatarUrl);
    return this.getMe(userId);
  }

  /** The caller's privacy choices, with defaults for unset keys. */
  async getPrivacy(userId: string): Promise<PrivacySettings> {
    const found = await this.usersRepository.findSettings(userId, 'privacy');
    if (!found) throw new NotFoundException('User not found');
    return { ...DEFAULT_PRIVACY, ...found.value };
  }

  /** Changes only the privacy keys sent and returns all four. */
  async updatePrivacy(
    userId: string,
    dto: UpdatePrivacyDto,
  ): Promise<PrivacySettings> {
    const values = definedOnly(dto);
    if (Object.keys(values).length === 0) return this.getPrivacy(userId);
    const updated = await this.usersRepository.updateSettings(
      userId,
      'privacy',
      values,
    );
    if (!updated) throw new NotFoundException('User not found');
    return { ...DEFAULT_PRIVACY, ...updated.value };
  }

  /** The caller's push switches, with defaults (all on) for unset keys. */
  async getNotificationSettings(userId: string): Promise<NotificationSettings> {
    const found = await this.usersRepository.findSettings(
      userId,
      'notificationSettings',
    );
    if (!found) throw new NotFoundException('User not found');
    return { ...DEFAULT_NOTIFICATION_SETTINGS, ...found.value };
  }

  /** Changes only the switches sent and returns all four. */
  async updateNotificationSettings(
    userId: string,
    dto: UpdateNotificationSettingsDto,
  ): Promise<NotificationSettings> {
    const values = definedOnly(dto);
    if (Object.keys(values).length === 0) {
      return this.getNotificationSettings(userId);
    }
    const updated = await this.usersRepository.updateSettings(
      userId,
      'notificationSettings',
      values,
    );
    if (!updated) throw new NotFoundException('User not found');
    return { ...DEFAULT_NOTIFICATION_SETTINGS, ...updated.value };
  }

  /**
   * Sets a new, already OTP-verified phone number. 409 if another account
   * has it, 404 if the user is gone. Callers own the side effects (tokens,
   * sessions, group admin lists): see AuthService.verifyPhoneChange.
   */
  async changePhoneNumber(
    userId: string,
    phoneNumber: string,
  ): Promise<UserDocument> {
    const user = await this.usersRepository
      .updatePhoneNumber(userId, phoneNumber)
      .catch((error: unknown) => {
        if ((error as { code?: number })?.code === 11000) {
          throw new ConflictException('Phone number is already in use');
        }
        throw error;
      });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async exists(id: string): Promise<boolean> {
    return !!(await this.usersRepository.exists(id));
  }

  async updateRefreshToken(
    id: string,
    refreshToken: string | null,
  ): Promise<void> {
    await this.usersRepository.updateOne({ _id: id }, { refreshToken });
  }

  /** Returns the server-assigned `locationUpdatedAt` (FR-003b, single clock — R11). */
  async updateLocation(
    userId: string,
    lng: number,
    lat: number,
  ): Promise<Date> {
    const locationUpdatedAt = new Date();
    await this.usersRepository.updateOne(
      { _id: userId },
      {
        $set: {
          location: {
            type: 'Point',
            coordinates: [lng, lat],
          },
          locationUpdatedAt,
          isSharingLocation: true,
        },
      },
    );
    return locationUpdatedAt;
  }

  /** Stopping sharing keeps the last known `location` (for history/debugging)
   * but excludes the user from Following-tab queries until they share again. */
  async setSharingLocation(userId: string, enabled: boolean): Promise<void> {
    await this.usersRepository.updateOne(
      { _id: userId },
      {
        isSharingLocation: enabled,
      },
    );
  }

  async getNearbyUsers(
    userId: string,
    lng: number,
    lat: number,
    maxDistanceKm: number,
    allowedUserIds: string[],
  ) {
    return this.usersRepository.getNearbyUsers(
      userId,
      lng,
      lat,
      maxDistanceKm,
      allowedUserIds,
    );
  }

  async setGhostMode(userId: string, enabled: boolean): Promise<void> {
    await this.usersRepository.updateOne(
      { _id: userId },
      {
        isGhostMode: enabled,
      },
    );
  }

  async isGhostMode(userId: string): Promise<boolean> {
    const user = await this.usersRepository.findById(userId);
    return user?.isGhostMode === true;
  }

  async findManyByIds(ids: string[]) {
    return this.usersRepository.findManyByIds(ids);
  }

  /**
   * Given a list of phone numbers from the device contact list,
   * returns only those that are registered users in the app, and persists
   * the submitted list as the caller's `syncedContacts` (FR-005) so mutual
   * contacts can be evaluated for the Status feature.
   * Only safe public fields are returned (no password, no tokens), and each
   * contact's privacy settings apply: a hidden photo comes back as an empty
   * `avatarUrl`, a hidden last seen as `isOnline: false` without `updatedAt`.
   *
   * The app sends the whole address book at every start, so only the numbers
   * that were not in the last one count towards the limit (429).
   */
  async syncContacts(userId: string, phoneNumbers: string[]) {
    const known = new Set(
      await this.usersRepository.findSyncedContacts(userId),
    );
    await this.phoneLookups.count(
      userId,
      phoneNumbers.filter((number) => !known.has(number)).length,
    );
    await this.usersRepository.updateOne(
      { _id: userId },
      {
        $set: { syncedContacts: phoneNumbers },
      },
    );
    const contacts =
      await this.usersRepository.findByPhoneNumbers(phoneNumbers);
    if (!this.settingsReader || contacts.length === 0) return contacts;
    const visibility = await this.settingsReader.visibilityFor(
      userId,
      contacts.map((c) => String(c._id)),
    );
    return contacts.map((c) =>
      maskProfile(c, visibility.get(String(c._id)), ['updatedAt']),
    );
  }

  /** Forgets the numbers of the last contact sync. Safe to repeat. */
  async deleteContacts(userId: string): Promise<void> {
    await this.usersRepository.updateOne(
      { _id: userId },
      { $set: { syncedContacts: [] } },
    );
  }

  async findLocationPeerIds(userId: string): Promise<string[]> {
    return this.usersRepository.findLocationPeerIds(userId);
  }

  async findBlockedEitherWay(userId: string): Promise<Set<string>> {
    return this.usersRepository.findBlockedEitherWay(userId);
  }

  async updateOnlineStatus(userId: string, isOnline: boolean): Promise<void> {
    await this.usersRepository.updateOne({ _id: userId }, { isOnline });
  }
}
