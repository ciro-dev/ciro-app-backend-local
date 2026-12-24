import { randomUUID } from 'crypto';
import { Connection, Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import { ServiceBalanceEntriesRepository } from './repositories/service-balance-entries.repository';
import { ServiceSubscriptionsRepository } from './repositories/service-subscriptions.repository';
import {
  DEFAULT_SUBSCRIPTION_SERVICES,
  TRANSLATION_SERVICE,
} from './subscription-services';
import {
  GrantInput,
  SubscriptionInvariantError,
  SubscriptionsService,
  legacySubscriptionFields,
} from './subscriptions.service';

describe('SubscriptionsService', () => {
  const userId = new Types.ObjectId();
  let ownSession: {
    withTransaction: jest.Mock;
    endSession: jest.Mock;
    inTransaction: () => boolean;
  };
  let connection: { startSession: jest.Mock };
  let subscriptions: { findFor: jest.Mock; add: jest.Mock; take: jest.Mock };
  let entries: { findByIdempotencyKey: jest.Mock; insert: jest.Mock };
  let service: SubscriptionsService;

  const grant = (overrides: Partial<GrantInput> = {}): GrantInput => ({
    userId: userId.toHexString(),
    service: TRANSLATION_SERVICE,
    units: 60,
    reason: 'welcome',
    idempotencyKey: `welcome:${userId.toHexString()}`,
    ...overrides,
  });
  const consume = { userId, service: TRANSLATION_SERVICE, units: 15 };

  beforeEach(() => {
    ownSession = {
      withTransaction: jest.fn(async (fn: () => Promise<void>) => fn()),
      endSession: jest.fn().mockResolvedValue(undefined),
      inTransaction: () => true,
    };
    connection = { startSession: jest.fn().mockResolvedValue(ownSession) };
    subscriptions = {
      findFor: jest.fn().mockResolvedValue(null),
      add: jest.fn(),
      take: jest.fn(),
    };
    entries = {
      findByIdempotencyKey: jest.fn().mockResolvedValue(null),
      insert: jest.fn().mockResolvedValue({}),
    };
    service = new SubscriptionsService(
      connection as unknown as Connection,
      DEFAULT_SUBSCRIPTION_SERVICES,
      subscriptions as unknown as ServiceSubscriptionsRepository,
      entries as unknown as ServiceBalanceEntriesRepository,
    );
  });

  describe('getBalance', () => {
    it('gives a user with no record 0 units, active, in the catalogue unit', async () => {
      await expect(
        service.getBalance(userId.toHexString(), TRANSLATION_SERVICE),
      ).resolves.toEqual({
        service: 'translation',
        unit: 'second',
        balanceUnits: 0,
        status: 'active',
      });
      expect(subscriptions.findFor).toHaveBeenCalledWith(
        userId,
        'translation',
        undefined,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('returns the stored balance, status and end date', async () => {
      const expiresAt = new Date('2027-01-01T00:00:00.000Z');
      subscriptions.findFor.mockResolvedValue({
        unit: 'second',
        balanceUnits: 90,
        status: 'expired',
        expiresAt,
      });

      await expect(
        service.getBalance(userId, TRANSLATION_SERVICE),
      ).resolves.toEqual({
        service: 'translation',
        unit: 'second',
        balanceUnits: 90,
        status: 'expired',
        expiresAt,
      });
    });

    it.each(['unknown', 'constructor', '__proto__'])(
      'refuses the service %p, which is not in the catalogue',
      async (name) => {
        await expect(service.getBalance(userId, name)).rejects.toBeInstanceOf(
          SubscriptionInvariantError,
        );
        expect(subscriptions.findFor).not.toHaveBeenCalled();
      },
    );

    it('refuses a user id that is not an ObjectId', async () => {
      await expect(
        service.getBalance('listener-1', TRANSLATION_SERVICE),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    });
  });

  describe('grant', () => {
    it('adds the units and writes an entry with the reason, in its own transaction', async () => {
      const subscriptionId = new Types.ObjectId();
      subscriptions.add.mockResolvedValue({
        _id: subscriptionId,
        unit: 'second',
        balanceUnits: 60,
      });

      await expect(service.grant(grant())).resolves.toEqual({
        balanceUnits: 60,
        replayed: false,
      });

      expect(connection.startSession).toHaveBeenCalledTimes(1);
      expect(subscriptions.add).toHaveBeenCalledWith(
        userId,
        'translation',
        'second',
        60,
        ownSession,
      );
      expect(entries.insert).toHaveBeenCalledWith(
        {
          idempotencyKey: `welcome:${userId.toHexString()}`,
          userId,
          service: 'translation',
          subscriptionId,
          reason: 'welcome',
          units: 60,
          balanceAfterUnits: 60,
        },
        ownSession,
      );
      expect(ownSession.endSession).toHaveBeenCalled();
    });

    it('keeps the payment of a purchase, by its UUID', async () => {
      const paymentId = randomUUID();
      subscriptions.add.mockResolvedValue({
        _id: new Types.ObjectId(),
        unit: 'second',
        balanceUnits: 600,
      });

      await service.grant(
        grant({
          units: 600,
          reason: 'purchase',
          paymentId,
          idempotencyKey: `purchase:${paymentId}`,
        }),
      );

      expect(entries.insert).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'purchase', paymentId }),
        ownSession,
      );
    });

    it.each([
      ['units of 0', { units: 0 }],
      ['negative units', { units: -60 }],
      ['units that are not whole', { units: 1.5 }],
      ['units that are not safe integers', { units: 2 ** 53 }],
      ['an empty key', { idempotencyKey: '  ' }],
      ['the usage reason', { reason: 'usage' as GrantInput['reason'] }],
      ['a purchase without its payment', { reason: 'purchase' as const }],
      ['an unknown service', { service: 'unknown' }],
      [
        'a purchase with an empty payment id',
        { reason: 'purchase' as const, paymentId: ' ' },
      ],
    ])('refuses %s before writing anything', async (_label, overrides) => {
      await expect(service.grant(grant(overrides))).rejects.toBeInstanceOf(
        SubscriptionInvariantError,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
      expect(subscriptions.add).not.toHaveBeenCalled();
    });

    it('writes nothing for a key it already used, and returns the balance now', async () => {
      entries.findByIdempotencyKey.mockResolvedValue({
        userId,
        service: 'translation',
        reason: 'welcome',
        units: 60,
      });
      subscriptions.findFor.mockResolvedValue({ balanceUnits: 45 });

      await expect(service.grant(grant())).resolves.toEqual({
        balanceUnits: 45,
        replayed: true,
      });
      expect(subscriptions.add).not.toHaveBeenCalled();
      expect(entries.insert).not.toHaveBeenCalled();
    });

    it.each([
      [
        'another user',
        {
          userId: new Types.ObjectId(),
          service: 'translation',
          reason: 'welcome',
        },
      ],
      ['another service', { userId, service: 'e2e_points', reason: 'welcome' }],
      ['a usage', { userId, service: 'translation', reason: 'usage' }],
    ])('refuses a key that %s used', async (_label, entry) => {
      entries.findByIdempotencyKey.mockResolvedValue({ units: 60, ...entry });

      await expect(service.grant(grant())).rejects.toBeInstanceOf(
        SubscriptionInvariantError,
      );
      expect(subscriptions.add).not.toHaveBeenCalled();
    });

    it('refuses a stored balance that counts another unit', async () => {
      subscriptions.add.mockResolvedValue({
        _id: new Types.ObjectId(),
        unit: 'minute',
        balanceUnits: 61,
      });

      await expect(service.grant(grant())).rejects.toBeInstanceOf(
        SubscriptionInvariantError,
      );
      expect(entries.insert).not.toHaveBeenCalled();
    });

    it("joins the caller's transaction instead of opening one", async () => {
      const callerSession = { inTransaction: () => true };
      subscriptions.add.mockResolvedValue({
        _id: new Types.ObjectId(),
        unit: 'second',
        balanceUnits: 60,
      });

      await service.grant(grant(), callerSession as unknown as ClientSession);

      expect(connection.startSession).not.toHaveBeenCalled();
      expect(subscriptions.add).toHaveBeenCalledWith(
        userId,
        'translation',
        'second',
        60,
        callerSession,
      );
      expect(entries.insert).toHaveBeenCalledWith(
        expect.anything(),
        callerSession,
      );
    });

    it('refuses a session with no transaction open', async () => {
      const session = { inTransaction: () => false };

      await expect(
        service.grant(grant(), session as unknown as ClientSession),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
      expect(subscriptions.add).not.toHaveBeenCalled();
    });

    it('runs again when a parallel call wrote the same key first', async () => {
      const duplicate = Object.assign(new Error('E11000'), { code: 11000 });
      ownSession.withTransaction
        .mockRejectedValueOnce(duplicate)
        .mockImplementation(async (fn: () => Promise<void>) => fn());
      entries.findByIdempotencyKey.mockResolvedValue({
        userId,
        service: 'translation',
        reason: 'welcome',
        units: 60,
      });
      subscriptions.findFor.mockResolvedValue({ balanceUnits: 60 });

      await expect(service.grant(grant())).resolves.toEqual({
        balanceUnits: 60,
        replayed: true,
      });
      expect(connection.startSession).toHaveBeenCalledTimes(2);
      expect(ownSession.endSession).toHaveBeenCalledTimes(2);
    });

    it('gives up after three duplicate keys', async () => {
      const duplicate = Object.assign(new Error('E11000'), { code: 11000 });
      ownSession.withTransaction.mockRejectedValue(duplicate);

      await expect(service.grant(grant())).rejects.toBe(duplicate);
      expect(connection.startSession).toHaveBeenCalledTimes(3);
    });
  });

  describe('consume', () => {
    const subscriptionId = new Types.ObjectId();

    it('takes the units and writes a usage entry', async () => {
      subscriptions.findFor.mockResolvedValue({
        _id: subscriptionId,
        balanceUnits: 100,
      });
      subscriptions.take.mockResolvedValue({ balanceUnits: 85 });

      await expect(
        service.consume({ ...consume, idempotencyKey: 'usage:s1:15' }),
      ).resolves.toEqual({
        balanceUnits: 85,
        consumedUnits: 15,
        replayed: false,
      });

      expect(subscriptions.take).toHaveBeenCalledWith(
        subscriptionId,
        15,
        ownSession,
      );
      expect(entries.insert).toHaveBeenCalledWith(
        {
          idempotencyKey: 'usage:s1:15',
          userId,
          service: 'translation',
          subscriptionId,
          reason: 'usage',
          units: -15,
          balanceAfterUnits: 85,
        },
        ownSession,
      );
    });

    it('takes only what the balance holds', async () => {
      subscriptions.findFor.mockResolvedValue({
        _id: subscriptionId,
        balanceUnits: 10,
      });
      subscriptions.take.mockResolvedValue({ balanceUnits: 0 });

      await expect(
        service.consume({ ...consume, idempotencyKey: 'usage:s1:15' }),
      ).resolves.toEqual({
        balanceUnits: 0,
        consumedUnits: 10,
        replayed: false,
      });
      expect(subscriptions.take).toHaveBeenCalledWith(
        subscriptionId,
        10,
        ownSession,
      );
      expect(entries.insert).toHaveBeenCalledWith(
        expect.objectContaining({ units: -10, balanceAfterUnits: 0 }),
        ownSession,
      );
    });

    it.each([
      ['no record', null],
      ['an empty balance', { _id: subscriptionId, balanceUnits: 0 }],
    ])('writes nothing for %s', async (_label, record) => {
      subscriptions.findFor.mockResolvedValue(record);

      await expect(
        service.consume({ ...consume, idempotencyKey: 'usage:s1:15' }),
      ).resolves.toEqual({
        balanceUnits: 0,
        consumedUnits: 0,
        replayed: false,
      });
      expect(subscriptions.take).not.toHaveBeenCalled();
      expect(entries.insert).not.toHaveBeenCalled();
    });

    it('returns what an earlier call with the key took, and writes nothing', async () => {
      entries.findByIdempotencyKey.mockResolvedValue({
        userId,
        service: 'translation',
        reason: 'usage',
        units: -15,
      });
      subscriptions.findFor.mockResolvedValue({ balanceUnits: 70 });

      await expect(
        service.consume({ ...consume, idempotencyKey: 'usage:s1:15' }),
      ).resolves.toEqual({
        balanceUnits: 70,
        consumedUnits: 15,
        replayed: true,
      });
      expect(subscriptions.take).not.toHaveBeenCalled();
    });

    it('refuses a key that a grant used', async () => {
      entries.findByIdempotencyKey.mockResolvedValue({
        userId,
        service: 'translation',
        reason: 'welcome',
        units: 60,
      });

      await expect(
        service.consume({ ...consume, idempotencyKey: 'welcome:x' }),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    });

    it('fails when the balance changed outside the transaction', async () => {
      subscriptions.findFor.mockResolvedValue({
        _id: subscriptionId,
        balanceUnits: 100,
      });
      subscriptions.take.mockResolvedValue(null);

      await expect(
        service.consume({ ...consume, idempotencyKey: 'usage:s1:15' }),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
      expect(entries.insert).not.toHaveBeenCalled();
    });

    it.each([0, -1, 0.5])('refuses %p units', async (units) => {
      await expect(
        service.consume({ ...consume, units, idempotencyKey: 'usage:s1:15' }),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
      expect(connection.startSession).not.toHaveBeenCalled();
    });
  });

  describe('legacySubscriptionFields', () => {
    it.each([
      ['active', 'ACTIVE'],
      ['expired', 'EXPIRED'],
      ['cancelled', 'CANCELLED'],
    ] as const)('shows %s as tier FREE and status %s', (status, shown) => {
      expect(legacySubscriptionFields({ status })).toEqual({
        tier: 'FREE',
        status: shown,
      });
    });
  });
});
