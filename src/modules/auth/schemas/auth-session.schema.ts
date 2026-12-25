import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type SessionRevokedReason =
  | 'replaced'
  | 'logout'
  | 'unlinked'
  // The user changed their phone number on another phone.
  | 'phone_changed'
  // The user deleted their account.
  | 'account_deleted'
  // Staff banned the user.
  | 'banned';

export type SessionDeviceType = 'watch' | 'phone';

/**
 * 026 data-model §1.10: a per-device session for the Apple Watch (research R8).
 * The backend keeps one rotating refresh token per user, so a watch that
 * refreshed with the phone's token would log the phone out. The watch gets its
 * own session instead, rotated independently with the same revocation messages.
 *
 * Phone logins also get one session each (`deviceType: 'phone'`), so logging
 * in on a second phone no longer logs the first one out. A user has at most
 * one active watch session, but any number of active phone sessions.
 */
@Schema({
  collection: 'auth_sessions',
  timestamps: { createdAt: true, updatedAt: false },
})
export class AuthSession {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({ type: String, required: true, enum: ['watch', 'phone'] })
  deviceType: SessionDeviceType;

  /** SHA-256 of the current refresh token. */
  @Prop({ type: String, required: true })
  refreshTokenHash: string;

  @Prop({
    type: String,
    required: true,
    enum: ['active', 'revoked'],
    default: 'active',
  })
  status: 'active' | 'revoked';

  @Prop({
    type: String,
    enum: [
      'replaced',
      'logout',
      'unlinked',
      'phone_changed',
      'account_deleted',
      'banned',
    ],
  })
  revokedReason?: SessionRevokedReason;

  @Prop({ type: Date })
  lastRefreshedAt?: Date;

  @Prop({ type: Date })
  revokedAt?: Date;

  /**
   * When the session's current refresh token expires (its `exp`), moved on
   * at every rotation. Phone sessions are deleted then (TTL index below):
   * nothing can refresh them any more. Absent on rows from before this field.
   */
  @Prop({ type: Date })
  expiresAt?: Date;

  createdAt?: Date;
}

export type AuthSessionDocument = HydratedDocument<AuthSession>;
export const AuthSessionSchema = SchemaFactory.createForClass(AuthSession);

/**
 * Name of the index created before phone sessions existed: unique on every
 * active session, so it allowed only one active phone session per user.
 * `AuthSessionsRepository.onModuleInit` drops it where it still exists.
 */
export const LEGACY_ACTIVE_SESSION_INDEX = 'userId_1_deviceType_1';

// One active watch session per user. Phone sessions are not limited.
AuthSessionSchema.index(
  { userId: 1, deviceType: 1 },
  {
    name: 'one_active_watch_session_per_user',
    unique: true,
    partialFilterExpression: { status: 'active', deviceType: 'watch' },
  },
);

// Deletes phone sessions whose refresh token has expired. A phone that was
// reset or reinstalled never logs out, so without this its session would
// stay `active` forever. Watch sessions are left alone.
AuthSessionSchema.index(
  { expiresAt: 1 },
  {
    name: 'phone_session_ttl',
    expireAfterSeconds: 0,
    partialFilterExpression: { deviceType: 'phone' },
  },
);
