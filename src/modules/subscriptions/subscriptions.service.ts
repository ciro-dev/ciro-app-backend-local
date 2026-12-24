import { Inject, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types } from 'mongoose';
import { isDuplicateKeyError } from '../wallet/ledger.errors';
import { ServiceBalanceEntriesRepository } from './repositories/service-balance-entries.repository';
import { ServiceSubscriptionsRepository } from './repositories/service-subscriptions.repository';
import type { ServiceBalanceEntryDocument } from './schemas/service-balance-entry.schema';
import {
  SUBSCRIPTION_SERVICES,
  type SubscriptionServiceCatalogue,
  type SubscriptionServiceDefinition,
} from './subscription-services';
import {
  GRANT_REASONS,
  GrantReason,
  SubscriptionStatus,
} from './subscription.types';

export interface SubscriptionBalance {
  service: string;
  /** One unit of the balance, such as `second`. */
  unit: string;
  balanceUnits: number;
  status: SubscriptionStatus;
  /** When a monthly plan ends. Absent for packs. */
  expiresAt?: Date;
}

export interface GrantInput {
  userId: string | Types.ObjectId;
  service: string;
  units: number;
  reason: GrantReason;
  /** The same key writes once, however often the grant is called. */
  idempotencyKey: string;
  /**
   * The payment that paid for the units: its `Payment._id`, a UUID.
   * Required for `purchase`.
   */
  paymentId?: string;
}

export interface ConsumeInput {
  userId: string | Types.ObjectId;
  service: string;
  units: number;
  /** The same key writes once, however often the call is made. */
  idempotencyKey: string;
}

export interface GrantResult {
  /** The balance after the grant. */
  balanceUnits: number;
  /** True when the key was used before and nothing was written. */
  replayed: boolean;
}

export interface ConsumeResult {
  /** The balance left. */
  balanceUnits: number;
  /** What was taken: never more than the balance held. */
  consumedUnits: number;
  /** True when the key was used before and nothing was written. */
  replayed: boolean;
}

export interface TakeBackInput {
  userId: string | Types.ObjectId;
  service: string;
  /** The idempotency key of the grant to take back, such as a purchase's. */
  grantKey: string;
  /** The same key writes once, however often the call is made. */
  idempotencyKey: string;
}

export interface TakeBackResult {
  /** The balance left. */
  balanceUnits: number;
  /** What was taken: the grant's units, or the whole balance if lower. */
  takenUnits: number;
  /** True when the key was used before and nothing was written. */
  replayed: boolean;
}

export interface GiveBackInput {
  userId: string | Types.ObjectId;
  service: string;
  /** The idempotency key of the take-back to undo. */
  takeBackKey: string;
  /** The same key writes once, however often the call is made. */
  idempotencyKey: string;
}

export interface GiveBackResult {
  /** The balance after the units came back. */
  balanceUnits: number;
  /** What came back: exactly what the take-back took. */
  givenUnits: number;
  /** True when the key was used before and nothing was written. */
  replayed: boolean;
}

/** The kinds of change one idempotency key can name. */
type ChangeKind = 'grant' | 'consume' | 'take_back' | 'give_back';

function kindOf(entry: ServiceBalanceEntryDocument): ChangeKind {
  if (entry.reason === 'usage') return 'consume';
  if (entry.reason === 'refund') {
    return entry.units < 0 ? 'take_back' : 'give_back';
  }
  return 'grant';
}

/** A call the module refuses: a bug in the caller, never a user's mistake. */
export class SubscriptionInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubscriptionInvariantError';
  }
}

/** Attempts when a parallel transaction wrote the same key first. */
const DUPLICATE_KEY_ATTEMPTS = 3;

const OBJECT_ID = /^[0-9a-f]{24}$/i;

function objectId(id: string | Types.ObjectId, field: string): Types.ObjectId {
  if (id instanceof Types.ObjectId) return id;
  if (typeof id === 'string' && OBJECT_ID.test(id)) {
    return new Types.ObjectId(id);
  }
  throw new SubscriptionInvariantError(
    `${field} must be an ObjectId, got "${String(id)}"`,
  );
}

function assertUnits(units: number): void {
  if (!Number.isSafeInteger(units) || units <= 0) {
    throw new SubscriptionInvariantError(
      `units must be a positive safe integer, got ${units}`,
    );
  }
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || !key.trim()) {
    throw new SubscriptionInvariantError('idempotencyKey must not be empty');
  }
}

function assertPaymentId(id: string): void {
  if (typeof id !== 'string' || !id.trim()) {
    throw new SubscriptionInvariantError('paymentId must not be empty');
  }
}

/**
 * The `tier` and `status` that `GET /users/me` and `GET /translation/balance`
 * showed when the balance lived on `User`. No tiers exist, so every user is
 * `FREE`.
 */
export function legacySubscriptionFields(
  balance: Pick<SubscriptionBalance, 'status'>,
): { tier: 'FREE'; status: Uppercase<SubscriptionStatus> } {
  return {
    tier: 'FREE',
    status: balance.status.toUpperCase() as Uppercase<SubscriptionStatus>,
  };
}

/**
 * Each user's balance in each service (Payment task 5), and the only way to
 * read or change one. Every change writes the balance and an entry that
 * explains it, in one transaction.
 */
@Injectable()
export class SubscriptionsService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @Inject(SUBSCRIPTION_SERVICES)
    private readonly services: SubscriptionServiceCatalogue,
    private readonly subscriptions: ServiceSubscriptionsRepository,
    private readonly entries: ServiceBalanceEntriesRepository,
  ) {}

  /** The user's balance. A user with no record has 0. Writes nothing. */
  async getBalance(
    userId: string | Types.ObjectId,
    service: string,
    session?: ClientSession,
  ): Promise<SubscriptionBalance> {
    const { unit } = this.definition(service);
    const subscription = await this.subscriptions.findFor(
      objectId(userId, 'userId'),
      service,
      session,
    );
    return {
      service,
      unit: subscription?.unit ?? unit,
      balanceUnits: subscription?.balanceUnits ?? 0,
      status: subscription?.status ?? 'active',
      ...(subscription?.expiresAt ? { expiresAt: subscription.expiresAt } : {}),
    };
  }

  /**
   * Adds `units` to the balance, with an entry that gives the reason. Pass
   * `session` to add them in the caller's transaction, as a payment
   * handler's `onPaid` does.
   */
  async grant(
    input: GrantInput,
    session?: ClientSession,
  ): Promise<GrantResult> {
    const { unit } = this.definition(input.service);
    assertUnits(input.units);
    assertKey(input.idempotencyKey);
    if (!GRANT_REASONS.includes(input.reason)) {
      throw new SubscriptionInvariantError(
        `grant does not accept the reason "${input.reason}"`,
      );
    }
    if (input.reason === 'purchase' && input.paymentId === undefined) {
      throw new SubscriptionInvariantError('A purchase needs its paymentId');
    }
    if (input.paymentId !== undefined) assertPaymentId(input.paymentId);
    const userId = objectId(input.userId, 'userId');

    return this.inTransaction(session, async (s) => {
      const previous = await this.previousEntry(
        input.idempotencyKey,
        userId,
        input.service,
        'grant',
        s,
      );
      if (previous) {
        return {
          balanceUnits: await this.balanceOf(userId, input.service, s),
          replayed: true,
        };
      }

      const subscription = await this.subscriptions.add(
        userId,
        input.service,
        unit,
        input.units,
        s,
      );
      if (subscription.unit !== unit) {
        throw new SubscriptionInvariantError(
          `The ${input.service} balance counts "${subscription.unit}", but the catalogue says "${unit}"`,
        );
      }
      await this.entries.insert(
        {
          idempotencyKey: input.idempotencyKey,
          userId,
          service: input.service,
          subscriptionId: subscription._id,
          reason: input.reason,
          units: input.units,
          balanceAfterUnits: subscription.balanceUnits,
          ...(input.paymentId === undefined
            ? {}
            : { paymentId: input.paymentId }),
        },
        s,
      );
      return { balanceUnits: subscription.balanceUnits, replayed: false };
    });
  }

  /**
   * Takes `units` from the balance, or all of it when it holds fewer, with
   * a `usage` entry. Taking 0 writes nothing, so the key stays unused.
   */
  async consume(
    input: ConsumeInput,
    session?: ClientSession,
  ): Promise<ConsumeResult> {
    this.definition(input.service);
    assertUnits(input.units);
    assertKey(input.idempotencyKey);
    const userId = objectId(input.userId, 'userId');

    return this.inTransaction(session, async (s) => {
      const previous = await this.previousEntry(
        input.idempotencyKey,
        userId,
        input.service,
        'consume',
        s,
      );
      if (previous) {
        return {
          balanceUnits: await this.balanceOf(userId, input.service, s),
          consumedUnits: -previous.units,
          replayed: true,
        };
      }

      const subscription = await this.subscriptions.findFor(
        userId,
        input.service,
        s,
      );
      const taken = Math.min(input.units, subscription?.balanceUnits ?? 0);
      if (!subscription || taken === 0) {
        return {
          balanceUnits: subscription?.balanceUnits ?? 0,
          consumedUnits: 0,
          replayed: false,
        };
      }

      const after = await this.subscriptions.take(subscription._id, taken, s);
      if (!after) {
        // The transaction read the balance, so a parallel change ends in a
        // write conflict and a retry. Only a write outside this module
        // gets here.
        throw new SubscriptionInvariantError(
          `The ${input.service} balance of ${userId.toHexString()} changed during the transaction`,
        );
      }
      await this.entries.insert(
        {
          idempotencyKey: input.idempotencyKey,
          userId,
          service: input.service,
          subscriptionId: subscription._id,
          reason: 'usage',
          units: -taken,
          balanceAfterUnits: after.balanceUnits,
        },
        s,
      );
      return {
        balanceUnits: after.balanceUnits,
        consumedUnits: taken,
        replayed: false,
      };
    });
  }

  /**
   * Takes back the units of a grant, such as a refunded purchase, with a
   * `refund` entry. The balance never goes below 0: when it holds fewer
   * units than the grant, all of it is taken. Taking 0 writes nothing.
   */
  async takeBack(
    input: TakeBackInput,
    session?: ClientSession,
  ): Promise<TakeBackResult> {
    this.definition(input.service);
    assertKey(input.grantKey);
    assertKey(input.idempotencyKey);
    const userId = objectId(input.userId, 'userId');

    return this.inTransaction(session, async (s) => {
      const previous = await this.previousEntry(
        input.idempotencyKey,
        userId,
        input.service,
        'take_back',
        s,
      );
      if (previous) {
        return {
          balanceUnits: await this.balanceOf(userId, input.service, s),
          takenUnits: -previous.units,
          replayed: true,
        };
      }

      const grant = await this.entries.findByIdempotencyKey(input.grantKey, s);
      if (
        !grant ||
        !grant.userId.equals(userId) ||
        grant.service !== input.service ||
        kindOf(grant) !== 'grant'
      ) {
        throw new SubscriptionInvariantError(
          `No ${input.service} grant of ${userId.toHexString()} has the key "${input.grantKey}"`,
        );
      }

      const subscription = await this.subscriptions.findFor(
        userId,
        input.service,
        s,
      );
      const taken = Math.min(grant.units, subscription?.balanceUnits ?? 0);
      if (!subscription || taken === 0) {
        return {
          balanceUnits: subscription?.balanceUnits ?? 0,
          takenUnits: 0,
          replayed: false,
        };
      }

      const after = await this.subscriptions.take(subscription._id, taken, s);
      if (!after) {
        // As in consume: only a write outside this module gets here.
        throw new SubscriptionInvariantError(
          `The ${input.service} balance of ${userId.toHexString()} changed during the transaction`,
        );
      }
      await this.entries.insert(
        {
          idempotencyKey: input.idempotencyKey,
          userId,
          service: input.service,
          subscriptionId: subscription._id,
          reason: 'refund',
          units: -taken,
          balanceAfterUnits: after.balanceUnits,
          ...(grant.paymentId === undefined
            ? {}
            : { paymentId: grant.paymentId }),
        },
        s,
      );
      return {
        balanceUnits: after.balanceUnits,
        takenUnits: taken,
        replayed: false,
      };
    });
  }

  /**
   * Gives back exactly what a take-back took, when its refund was reversed,
   * with a `refund` entry. A take-back that took nothing wrote no entry, so
   * nothing comes back.
   */
  async giveBack(
    input: GiveBackInput,
    session?: ClientSession,
  ): Promise<GiveBackResult> {
    const { unit } = this.definition(input.service);
    assertKey(input.takeBackKey);
    assertKey(input.idempotencyKey);
    const userId = objectId(input.userId, 'userId');

    return this.inTransaction(session, async (s) => {
      const previous = await this.previousEntry(
        input.idempotencyKey,
        userId,
        input.service,
        'give_back',
        s,
      );
      if (previous) {
        return {
          balanceUnits: await this.balanceOf(userId, input.service, s),
          givenUnits: previous.units,
          replayed: true,
        };
      }

      const takeBack = await this.entries.findByIdempotencyKey(
        input.takeBackKey,
        s,
      );
      if (!takeBack) {
        return {
          balanceUnits: await this.balanceOf(userId, input.service, s),
          givenUnits: 0,
          replayed: false,
        };
      }
      if (
        !takeBack.userId.equals(userId) ||
        takeBack.service !== input.service ||
        kindOf(takeBack) !== 'take_back'
      ) {
        throw new SubscriptionInvariantError(
          `The key "${input.takeBackKey}" names no ${input.service} take-back of ${userId.toHexString()}`,
        );
      }

      const given = -takeBack.units;
      const subscription = await this.subscriptions.add(
        userId,
        input.service,
        unit,
        given,
        s,
      );
      await this.entries.insert(
        {
          idempotencyKey: input.idempotencyKey,
          userId,
          service: input.service,
          subscriptionId: subscription._id,
          reason: 'refund',
          units: given,
          balanceAfterUnits: subscription.balanceUnits,
          ...(takeBack.paymentId === undefined
            ? {}
            : { paymentId: takeBack.paymentId }),
        },
        s,
      );
      return {
        balanceUnits: subscription.balanceUnits,
        givenUnits: given,
        replayed: false,
      };
    });
  }

  private definition(service: string): SubscriptionServiceDefinition {
    const definition = Object.prototype.hasOwnProperty.call(
      this.services,
      service,
    )
      ? this.services[service]
      : undefined;
    if (!definition) {
      throw new SubscriptionInvariantError(
        `Unknown subscription service "${service}"`,
      );
    }
    return definition;
  }

  /**
   * The entry an earlier call wrote with `key`, if any. A key belongs to
   * one user, one service and one kind of change: reusing it for another
   * is a bug, and throws.
   */
  private async previousEntry(
    key: string,
    userId: Types.ObjectId,
    service: string,
    kind: ChangeKind,
    session: ClientSession,
  ): Promise<ServiceBalanceEntryDocument | null> {
    const entry = await this.entries.findByIdempotencyKey(key, session);
    if (!entry) return null;
    if (
      !entry.userId.equals(userId) ||
      entry.service !== service ||
      kindOf(entry) !== kind
    ) {
      throw new SubscriptionInvariantError(
        `The idempotency key "${key}" was used for another change`,
      );
    }
    return entry;
  }

  private async balanceOf(
    userId: Types.ObjectId,
    service: string,
    session: ClientSession,
  ): Promise<number> {
    const subscription = await this.subscriptions.findFor(
      userId,
      service,
      session,
    );
    return subscription?.balanceUnits ?? 0;
  }

  /**
   * Runs `fn` in the caller's transaction, or in one of its own. Its own
   * runs again when a parallel call wrote the same key or created the same
   * subscription first: the next run finds what that call wrote.
   */
  private async inTransaction<T>(
    session: ClientSession | undefined,
    fn: (session: ClientSession) => Promise<T>,
  ): Promise<T> {
    if (session) {
      if (!session.inTransaction()) {
        throw new SubscriptionInvariantError(
          'A session passed in must have a transaction open',
        );
      }
      return fn(session);
    }
    for (let attempt = 1; ; attempt++) {
      const own = await this.connection.startSession();
      try {
        let result!: T;
        await own.withTransaction(async () => {
          result = await fn(own);
        });
        return result;
      } catch (err) {
        if (attempt < DUPLICATE_KEY_ATTEMPTS && isDuplicateKeyError(err)) {
          continue;
        }
        throw err;
      } finally {
        await own.endSession();
      }
    }
  }
}
