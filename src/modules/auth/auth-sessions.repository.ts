import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { UsersRepository } from '../users/users.repository';
import {
  AuthSession,
  AuthSessionDocument,
  LEGACY_ACTIVE_SESSION_INDEX,
  SessionDeviceType,
  SessionRevokedReason,
} from './schemas/auth-session.schema';

/** MongoDB `IndexNotFound`: another instance dropped the index first. */
const INDEX_NOT_FOUND = 27;

@Injectable()
export class AuthSessionsRepository implements OnModuleInit {
  private readonly logger = new Logger(AuthSessionsRepository.name);

  constructor(
    @InjectModel(AuthSession.name)
    private readonly model: Model<AuthSessionDocument>,
    // Optional for older test setups: without it no account counts as closed.
    @Optional() private readonly users?: UsersRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      if (await this.dropLegacyActiveIndex()) {
        this.logger.log(
          `Dropped index ${LEGACY_ACTIVE_SESSION_INDEX}: users may now have several active phone sessions`,
        );
      }
    } catch (err) {
      // Phone logins still work while the old index exists, but a second
      // phone login for the same user fails with a duplicate key error.
      this.logger.error(
        `Could not drop index ${LEGACY_ACTIVE_SESSION_INDEX} on auth_sessions: ${(err as Error).message}`,
      );
    }
  }

  /**
   * One-off migration. Databases created before phone sessions have a unique
   * index on every active session, which allows only one active phone session
   * per user. Drops it and builds the schema's watch-only index. Returns
   * whether it dropped anything; safe to run on every boot and on several
   * instances at once.
   */
  async dropLegacyActiveIndex(): Promise<boolean> {
    // Let Mongoose finish its own index build first. It may fail while the
    // old index exists; that is the case this method repairs.
    await this.model.init().catch(() => undefined);

    let indexes: { name?: string }[];
    try {
      indexes = await this.model.collection.indexes();
    } catch {
      return false; // No collection yet: Mongoose creates the new index with it.
    }
    if (!indexes.some((i) => i.name === LEGACY_ACTIVE_SESSION_INDEX)) {
      return false;
    }

    await this.model.collection
      .dropIndex(LEGACY_ACTIVE_SESSION_INDEX)
      .catch((err: { code?: number }) => {
        if (err.code !== INDEX_NOT_FOUND) throw err;
      });
    await this.model.createIndexes();
    return true;
  }

  /** [expiresAt]: when the refresh token expires (see the schema's TTL index). */
  create(
    userId: string,
    refreshTokenHash: string,
    id?: Types.ObjectId,
    deviceType: SessionDeviceType = 'watch',
    expiresAt?: Date,
  ): Promise<AuthSessionDocument> {
    return this.model.create({
      ...(id ? { _id: id } : {}),
      userId: new Types.ObjectId(userId),
      deviceType,
      refreshTokenHash,
      status: 'active',
      ...(expiresAt ? { expiresAt } : {}),
    });
  }

  findById(id: string): Promise<AuthSessionDocument | null> {
    if (!Types.ObjectId.isValid(id)) return Promise.resolve(null);
    return this.model.findById(id).exec();
  }

  findActiveByUser(userId: string): Promise<AuthSessionDocument | null> {
    return this.model
      .findOne({
        userId: new Types.ObjectId(userId),
        deviceType: 'watch',
        status: 'active',
      })
      .exec();
  }

  /**
   * Rotates the hash only if it is still the one presented (a concurrent
   * refresh loses). [expiresAt] is the new refresh token's expiry.
   */
  rotate(
    id: Types.ObjectId,
    expectedHash: string,
    newHash: string,
    expiresAt?: Date,
  ): Promise<AuthSessionDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: 'active', refreshTokenHash: expectedHash },
        {
          $set: {
            refreshTokenHash: newHash,
            lastRefreshedAt: new Date(),
            ...(expiresAt ? { expiresAt } : {}),
          },
        },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /**
   * Revokes the user's active watch session. Returns the ids of the sessions
   * that were active, so their open sockets can be ended (empty if none).
   * Phone sessions are left alone, so a new watch login never logs out a phone.
   */
  async revokeActiveForUser(
    userId: string,
    reason: SessionRevokedReason,
  ): Promise<string[]> {
    const filter = {
      userId: new Types.ObjectId(userId),
      deviceType: 'watch' as const,
      status: 'active' as const,
    };
    // Read the ids first, then revoke with the same filter as before, so a
    // session created in between is still revoked (it has no sockets yet).
    const active = await this.model
      .find(filter, { _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    await this.model
      .updateMany(filter, {
        $set: {
          status: 'revoked',
          revokedReason: reason,
          revokedAt: new Date(),
        },
      })
      .exec();
    return active.map((s) => s._id.toString());
  }

  /**
   * Phone logout: revokes one phone session, only while [expectedHash] is its
   * current refresh token hash, so an old rotated token cannot log a phone
   * out. Returns whether a session was revoked.
   */
  async revokePhoneSession(
    id: string,
    userId: string,
    expectedHash: string,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(id)) return false;
    const res = await this.model
      .updateOne(
        {
          _id: new Types.ObjectId(id),
          userId: new Types.ObjectId(userId),
          deviceType: 'phone',
          status: 'active',
          refreshTokenHash: expectedHash,
        },
        {
          $set: {
            status: 'revoked',
            revokedReason: 'logout',
            revokedAt: new Date(),
          },
        },
      )
      .exec();
    return res.modifiedCount > 0;
  }

  /**
   * Phone-number change: revokes every active phone session of the user
   * except [keepSessionId] (the phone that made the change). Returns the ids
   * that were active, so their open sockets can be ended. Watch sessions are
   * left alone.
   */
  async revokeOtherPhoneSessions(
    userId: string,
    keepSessionId: string | undefined,
    reason: SessionRevokedReason,
  ): Promise<string[]> {
    const filter = {
      userId: new Types.ObjectId(userId),
      deviceType: 'phone' as const,
      status: 'active' as const,
      ...(keepSessionId && Types.ObjectId.isValid(keepSessionId)
        ? { _id: { $ne: new Types.ObjectId(keepSessionId) } }
        : {}),
    };
    // Same read-then-revoke order as revokeActiveForUser.
    const active = await this.model
      .find(filter, { _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    await this.model
      .updateMany(filter, {
        $set: {
          status: 'revoked',
          revokedReason: reason,
          revokedAt: new Date(),
        },
      })
      .exec();
    return active.map((s) => s._id.toString());
  }

  /**
   * Re-issues an active phone session's refresh token without the old one
   * (phone-number change: the caller is authenticated by its access token).
   * The old refresh token stops working. Returns false if the session is no
   * longer an active phone session of this user.
   */
  async replacePhoneRefreshHash(
    id: string,
    userId: string,
    newHash: string,
    expiresAt?: Date,
  ): Promise<boolean> {
    if (!Types.ObjectId.isValid(id)) return false;
    const res = await this.model
      .updateOne(
        {
          _id: new Types.ObjectId(id),
          userId: new Types.ObjectId(userId),
          deviceType: 'phone',
          status: 'active',
        },
        {
          $set: {
            refreshTokenHash: newHash,
            lastRefreshedAt: new Date(),
            ...(expiresAt ? { expiresAt } : {}),
          },
        },
      )
      .exec();
    return res.matchedCount > 0;
  }

  async isActive(id: string): Promise<boolean> {
    const doc = await this.findById(id);
    return doc?.status === 'active';
  }

  /**
   * Whether the account is deleted or banned. For access tokens from before
   * sessions existed: they name no session, so no revoked session stops them.
   */
  async isAccountClosed(userId: string): Promise<boolean> {
    if (!this.users || !Types.ObjectId.isValid(userId)) return false;
    return this.users.isClosed(userId);
  }
}
