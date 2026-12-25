import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type UserDocument = User & Document;

/** Who may see a piece of the user's profile (privacy screen in the app). */
export enum PrivacyAudience {
  EVERYONE = 'everyone',
  CONTACTS = 'contacts',
  NOBODY = 'nobody',
}

/**
 * Applied through `UserSettingsReader` (users/settings) where the data leaves
 * the server: presence (chat gateway, map), avatar/bio (sync-contacts, map,
 * status, reels) and status visibility (status, map Explore). "contacts" =
 * the viewer's number is in this user's `syncedContacts`. Family and Ciro
 * Fuel links are exempt.
 */
@Schema({ _id: false })
export class PrivacySettings {
  @Prop({
    type: String,
    enum: PrivacyAudience,
    default: PrivacyAudience.CONTACTS,
  })
  lastSeen: PrivacyAudience;

  @Prop({
    type: String,
    enum: PrivacyAudience,
    default: PrivacyAudience.EVERYONE,
  })
  profilePhoto: PrivacyAudience;

  @Prop({
    type: String,
    enum: PrivacyAudience,
    default: PrivacyAudience.CONTACTS,
  })
  about: PrivacyAudience;

  @Prop({
    type: String,
    enum: PrivacyAudience,
    default: PrivacyAudience.CONTACTS,
  })
  status: PrivacyAudience;
}

/**
 * Server-side push switches (notification screen in the app). "Vibrate" is
 * a device setting and is not stored here. `PushService` checks them before
 * a visible phone push (`UserSettingsReader.pushEnabled`). With `calls` off, a
 * call rings only while the app is open (`CallPushService`).
 */
@Schema({ _id: false })
export class NotificationSettings {
  @Prop({ default: true })
  messages: boolean;

  @Prop({ default: true })
  calls: boolean;

  @Prop({ default: true })
  status: boolean;

  @Prop({ default: true })
  app: boolean;
}

/** App languages (assets/translations in the Flutter app). */
export enum UserLanguage {
  EN = 'en',
  AR = 'ar',
}

@Schema({ _id: false })
export class Location {
  @Prop({ type: String, enum: ['Point'], default: 'Point' })
  type: string;

  @Prop({ type: [Number], required: false })
  coordinates: number[]; // [longitude, latitude]
}

export enum UserRole {
  USER = 'user',
  /** Can change the AI services. Granted only by `src/scripts/user-role.ts`. */
  SUPER_ADMIN = 'super_admin',
}

/** Characters of a stored `ciroId`; the same set as reel @mentions. */
export const CIRO_ID_RE = /^[a-z0-9_]+$/;

@Schema({ timestamps: true })
export class User {
  _id: Types.ObjectId;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true, unique: true })
  phoneNumber: string;

  // Pre-existing gap found while wiring 021-reels-video-feed (v2): every
  // `.select()` projection in users.repository.ts already asked for
  // `avatarUrl`, but no such field was ever declared on the schema, so it
  // was silently dropped from every read (Mongoose ignores undeclared
  // fields in strict mode). Declaring it here is what makes those existing
  // projections — and FR-044/FR-046's avatar binding — actually work.
  @Prop({ default: '' })
  avatarUrl: string;

  // 021-reels-video-feed (v2): Reels profile fields on the shared user
  // identity (clarified — one identity for chat + Reels, not a separate
  // profile entity). `UsersService.create` generates one for every new
  // account; `sparse: true` allows older accounts that have none.
  // Always lowercase: `lowercase` converts writes and query filters.
  @Prop({
    type: String,
    required: false,
    unique: true,
    sparse: true,
    lowercase: true,
    match: CIRO_ID_RE,
  })
  ciroId?: string;

  // When the user last changed `ciroId` through `PUT /users/me/ciro-id`,
  // which allows one change per 15 days. Unset until the first change; a
  // generated ciroId does not set it.
  @Prop({ type: Date, required: false })
  ciroIdChangedAt?: Date;

  @Prop({ default: '' })
  bio: string;

  // Stored counters (FR-055) — never computed by scanning relations at read
  // time. Kept in sync with `$inc` alongside the relation write that causes
  // the change (see ReelsDbRepository).
  @Prop({ default: 0 })
  followersCount: number;

  @Prop({ default: 0 })
  followingCount: number;

  @Prop({ default: 0 })
  totalLikes: number;

  @Prop({ required: false }) // fallback
  email?: string;

  /**
   * Left over from password logins, which are gone (login is by SMS code).
   * Nothing writes or reads it. `select: false` keeps an old value out of
   * every response until `src/scripts/remove-passwords.ts` has removed it.
   */
  @Prop({ required: false, select: false })
  password?: string;

  @Prop({ default: false })
  isPhoneVerified: boolean;

  // Never read from or written to by an API route. `select: false` keeps it
  // out of every user the API returns; see `UsersRepository.findRole`.
  @Prop({
    type: String,
    enum: UserRole,
    default: UserRole.USER,
    select: false,
  })
  role: UserRole;

  @Prop({ required: false })
  fcmToken?: string;

  @Prop({ required: false })
  refreshToken?: string;

  @Prop({ default: false })
  isOnline: boolean;

  @Prop({ type: Location, index: '2dsphere', required: false })
  location?: Location;

  // 018-snap-map-realtime: server-assigned write timestamp for `location`.
  // Drives idempotent ordering (FR-022a) and "nearby" staleness (24h, R5).
  @Prop({ type: Date, required: false })
  locationUpdatedAt?: Date;

  // 018-snap-map-realtime: global Ghost Mode (FR-011). When true, this user
  // is excluded from all map authorization results and fan-out.
  @Prop({ default: false })
  isGhostMode: boolean;

  // 018-snap-map-realtime: distinct from `location` existing at all — a user
  // who shared once and then explicitly stopped still has `location` set
  // (last known position) but must not reappear in Following-tab queries
  // until they start sharing again.
  @Prop({ default: false })
  isSharingLocation: boolean;

  @Prop({ type: PrivacySettings, default: () => ({}) })
  privacy: PrivacySettings;

  @Prop({ type: NotificationSettings, default: () => ({}) })
  notificationSettings: NotificationSettings;

  // Preferred app language, for localized pushes and SMS later. Unset until
  // the app sends it; readers fall back to English.
  @Prop({ type: String, enum: UserLanguage, required: false })
  language?: UserLanguage;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  blockedUsers: Types.ObjectId[];

  @Prop({ type: [String], default: [] })
  syncedContacts: string[];

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  defaultStatusAudience: Types.ObjectId[];

  // Set when the user deleted their account. The document stays, without
  // their personal data (`UsersRepository.anonymize`), and lookups treat the
  // user as gone.
  @Prop({ type: Date, required: false })
  deletedAt?: Date;

  // Set while staff keep this person out (`ModerationService.ban`): no login,
  // and nobody else sees them (`users/blocks.ts`).
  @Prop({ type: Date, required: false })
  bannedAt?: Date;

  /** For staff. The person never sees it. */
  @Prop({ type: String, required: false })
  banReason?: string;
}

export const UserSchema = SchemaFactory.createForClass(User);

UserSchema.index({ syncedContacts: 1 });
// Read with every block lookup (users/blocks.ts); nearly always empty.
UserSchema.index({ bannedAt: 1 }, { sparse: true });
// 021-reels-video-feed (v2): reverse-block lookup (FR-052/053) — "who has
// blocked me" is `{ blockedUsers: myId }`, serviced by this multikey index.
UserSchema.index({ blockedUsers: 1 });
// User search by name (FR-057/FR-058, endpoint 18).
UserSchema.index({ name: 1 });
