import { randomUUID } from 'crypto';
import {
  getConnectionToken,
  getModelToken,
  MongooseModule,
} from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Connection, Model, Types } from 'mongoose';
import {
  BALANCE_ENTRIES_IMMUTABLE_MESSAGE,
  ServiceBalanceEntry,
  ServiceBalanceEntryDocument,
} from '../src/modules/subscriptions/schemas/service-balance-entry.schema';
import {
  ServiceProduct,
  ServiceProductDocument,
} from '../src/modules/subscriptions/schemas/service-product.schema';
import {
  ServiceSubscription,
  ServiceSubscriptionDocument,
} from '../src/modules/subscriptions/schemas/service-subscription.schema';
import {
  DEFAULT_SUBSCRIPTION_SERVICES,
  SUBSCRIPTION_SERVICES,
  TRANSLATION_SERVICE,
} from '../src/modules/subscriptions/subscription-services';
import { SubscriptionsModule } from '../src/modules/subscriptions/subscriptions.module';
import {
  GrantInput,
  SubscriptionInvariantError,
  SubscriptionsService,
} from '../src/modules/subscriptions/subscriptions.service';
import { startReplSet } from './helpers/replset';

/** A second service, known only to this test's catalogue. */
const POINTS = 'e2e_points';

/**
 * Payment task 5 on a real replica set: every change to a balance has an
 * entry that explains it, and a second service needs no change outside the
 * catalogue. No Redis is needed, and `.env` is not read.
 */
describe('Subscriptions (e2e)', () => {
  let replSet: MongoMemoryReplSet;
  let moduleRef: TestingModule;
  let subscriptions: SubscriptionsService;
  let connection: Connection;
  let records: Model<ServiceSubscriptionDocument>;
  let entries: Model<ServiceBalanceEntryDocument>;
  let products: Model<ServiceProductDocument>;

  const newUser = () => new Types.ObjectId().toHexString();

  const grantFor = (
    userId: string,
    overrides: Partial<GrantInput> = {},
  ): GrantInput => ({
    userId,
    service: TRANSLATION_SERVICE,
    units: 60,
    reason: 'admin',
    idempotencyKey: `admin:${userId}`,
    ...overrides,
  });

  beforeAll(async () => {
    replSet = await startReplSet();
    moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(replSet.getUri()), SubscriptionsModule],
    })
      .overrideProvider(SUBSCRIPTION_SERVICES)
      .useValue({
        ...DEFAULT_SUBSCRIPTION_SERVICES,
        [POINTS]: { unit: 'point' },
      })
      .compile();
    await moduleRef.init();

    subscriptions = moduleRef.get(SubscriptionsService);
    connection = moduleRef.get(getConnectionToken());
    records = moduleRef.get(getModelToken(ServiceSubscription.name));
    entries = moduleRef.get(getModelToken(ServiceBalanceEntry.name));
    products = moduleRef.get(getModelToken(ServiceProduct.name));
    // The unique indexes must exist before the checks that rely on them.
    await Promise.all([records.init(), entries.init(), products.init()]);
  }, 120_000);

  afterAll(async () => {
    await moduleRef?.close();
    await replSet?.stop();
  });

  function entriesOf(userId: string, service = TRANSLATION_SERVICE) {
    return entries
      .find({ userId: new Types.ObjectId(userId), service })
      .sort({ createdAt: 1, _id: 1 })
      .lean();
  }

  function recordCount(userId: string): Promise<number> {
    return records.countDocuments({ userId: new Types.ObjectId(userId) });
  }

  async function balance(userId: string, service = TRANSLATION_SERVICE) {
    return (await subscriptions.getBalance(userId, service)).balanceUnits;
  }

  it('gives a new user 0 seconds, active, and writes nothing', async () => {
    const userId = newUser();

    await expect(
      subscriptions.getBalance(userId, TRANSLATION_SERVICE),
    ).resolves.toEqual({
      service: 'translation',
      unit: 'second',
      balanceUnits: 0,
      status: 'active',
    });
    expect(await recordCount(userId)).toBe(0);
  });

  it('grants once per key, with an entry that gives the reason', async () => {
    const userId = newUser();
    const welcome = grantFor(userId, {
      units: 3_600,
      reason: 'welcome',
      idempotencyKey: `welcome:${userId}`,
    });

    await expect(subscriptions.grant(welcome)).resolves.toEqual({
      balanceUnits: 3_600,
      replayed: false,
    });
    await expect(subscriptions.grant(welcome)).resolves.toEqual({
      balanceUnits: 3_600,
      replayed: true,
    });

    expect(await entriesOf(userId)).toEqual([
      expect.objectContaining({
        reason: 'welcome',
        units: 3_600,
        balanceAfterUnits: 3_600,
        idempotencyKey: `welcome:${userId}`,
      }),
    ]);
    const record = await records
      .findOne({ userId: new Types.ObjectId(userId) })
      .lean();
    expect(record).toMatchObject({
      service: 'translation',
      unit: 'second',
      status: 'active',
      balanceUnits: 3_600,
    });
    expect(record?.expiresAt).toBeUndefined();
  });

  it('takes no more than the balance, and writes nothing when there is none', async () => {
    const userId = newUser();
    await subscriptions.grant(grantFor(userId, { units: 10 }));
    const first = {
      userId,
      service: TRANSLATION_SERVICE,
      units: 25,
      idempotencyKey: `usage:${userId}:25`,
    };

    await expect(subscriptions.consume(first)).resolves.toEqual({
      balanceUnits: 0,
      consumedUnits: 10,
      replayed: false,
    });
    await expect(
      subscriptions.consume({
        ...first,
        units: 5,
        idempotencyKey: `usage:${userId}:30`,
      }),
    ).resolves.toEqual({ balanceUnits: 0, consumedUnits: 0, replayed: false });
    await expect(subscriptions.consume(first)).resolves.toEqual({
      balanceUnits: 0,
      consumedUnits: 10,
      replayed: true,
    });

    expect(
      (await entriesOf(userId)).map((e) => [
        e.reason,
        e.units,
        e.balanceAfterUnits,
      ]),
    ).toEqual([
      ['admin', 10, 10],
      ['usage', -10, 0],
    ]);

    const stranger = newUser();
    await expect(
      subscriptions.consume({
        ...first,
        userId: stranger,
        idempotencyKey: `usage:${stranger}:25`,
      }),
    ).resolves.toEqual({ balanceUnits: 0, consumedUnits: 0, replayed: false });
    expect(await recordCount(stranger)).toBe(0);
  });

  it('keeps balances exact when calls run in parallel', async () => {
    const spender = newUser();
    await subscriptions.grant(grantFor(spender, { units: 100 }));

    const taken = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        subscriptions.consume({
          userId: spender,
          service: TRANSLATION_SERVICE,
          units: 10,
          idempotencyKey: `usage:${spender}:${i}`,
        }),
      ),
    );

    expect(taken.reduce((sum, r) => sum + r.consumedUnits, 0)).toBe(100);
    expect(await balance(spender)).toBe(0);
    const usage = (await entriesOf(spender)).filter(
      (e) => e.reason === 'usage',
    );
    expect(usage.map((e) => e.units)).toEqual(Array(10).fill(-10));
    expect(usage.map((e) => e.balanceAfterUnits).sort((a, b) => b - a)).toEqual(
      [90, 80, 70, 60, 50, 40, 30, 20, 10, 0],
    );

    const newcomer = newUser();
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        subscriptions.grant(
          grantFor(newcomer, {
            units: 7,
            idempotencyKey: `admin:${newcomer}:${i}`,
          }),
        ),
      ),
    );
    expect(await balance(newcomer)).toBe(70);
    expect(await recordCount(newcomer)).toBe(1);
    expect(await entriesOf(newcomer)).toHaveLength(10);

    const buyer = newUser();
    const purchase = grantFor(buyer, {
      units: 600,
      reason: 'purchase',
      paymentId: randomUUID(),
      idempotencyKey: `purchase:${buyer}`,
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => subscriptions.grant(purchase)),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balance(buyer)).toBe(600);
    expect(await entriesOf(buyer)).toHaveLength(1);
  });

  it("joins the caller's transaction: an abort saves nothing, a commit saves both", async () => {
    const userId = newUser();
    // `Payment._id` is a UUID, not an ObjectId.
    const paymentId = randomUUID();
    const session = await connection.startSession();
    try {
      session.startTransaction();
      await subscriptions.grant(
        grantFor(userId, {
          units: 600,
          reason: 'purchase',
          paymentId: randomUUID(),
          idempotencyKey: `purchase:${userId}:aborted`,
        }),
        session,
      );
      await session.abortTransaction();

      expect(await recordCount(userId)).toBe(0);
      expect(await entriesOf(userId)).toHaveLength(0);

      await session.withTransaction(async () => {
        await subscriptions.grant(
          grantFor(userId, {
            units: 600,
            reason: 'purchase',
            paymentId,
            idempotencyKey: `purchase:${userId}`,
          }),
          session,
        );
      });

      await expect(
        subscriptions.grant(grantFor(userId), session),
      ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    } finally {
      await session.endSession();
    }

    expect(await balance(userId)).toBe(600);
    const saved = await entriesOf(userId);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ reason: 'purchase', units: 600 });
    expect(saved[0].paymentId).toBe(paymentId);
  });

  it('keeps a second service apart, and refuses an unknown one', async () => {
    const userId = newUser();
    await subscriptions.grant(grantFor(userId, { units: 60 }));
    await subscriptions.grant(
      grantFor(userId, {
        service: POINTS,
        units: 5,
        reason: 'welcome',
        idempotencyKey: `welcome:${POINTS}:${userId}`,
      }),
    );
    await subscriptions.consume({
      userId,
      service: POINTS,
      units: 2,
      idempotencyKey: `usage:${POINTS}:${userId}`,
    });

    await expect(subscriptions.getBalance(userId, POINTS)).resolves.toEqual({
      service: POINTS,
      unit: 'point',
      balanceUnits: 3,
      status: 'active',
    });
    expect(await balance(userId)).toBe(60);
    expect(await recordCount(userId)).toBe(2);
    await expect(
      subscriptions.getBalance(userId, 'unknown'),
    ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    await expect(
      subscriptions.grant(grantFor(userId, { service: 'unknown' })),
    ).rejects.toBeInstanceOf(SubscriptionInvariantError);
  });

  it('refuses a key that another change used', async () => {
    const owner = newUser();
    const key = `welcome:${owner}`;
    await subscriptions.grant(
      grantFor(owner, { reason: 'welcome', idempotencyKey: key }),
    );

    await expect(
      subscriptions.grant(
        grantFor(newUser(), { reason: 'welcome', idempotencyKey: key }),
      ),
    ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    await expect(
      subscriptions.consume({
        userId: owner,
        service: TRANSLATION_SERVICE,
        units: 1,
        idempotencyKey: key,
      }),
    ).rejects.toBeInstanceOf(SubscriptionInvariantError);
    expect(await balance(owner)).toBe(60);
  });

  it('never lets an entry change or go away', async () => {
    const userId = newUser();
    await subscriptions.grant(grantFor(userId));
    const [{ _id }] = await entriesOf(userId);

    await expect(
      entries.updateOne({ _id }, { $set: { units: 1 } }),
    ).rejects.toThrow(BALANCE_ENTRIES_IMMUTABLE_MESSAGE);
    await expect(entries.deleteOne({ _id })).rejects.toThrow(
      BALANCE_ENTRIES_IMMUTABLE_MESSAGE,
    );
    await expect(entries.findOneAndDelete({ _id })).rejects.toThrow(
      BALANCE_ENTRIES_IMMUTABLE_MESSAGE,
    );
    const doc = await entries.findById(_id);
    doc!.units = 1;
    await expect(doc!.save()).rejects.toThrow(
      BALANCE_ENTRIES_IMMUTABLE_MESSAGE,
    );
    await expect(doc!.deleteOne()).rejects.toThrow(
      BALANCE_ENTRIES_IMMUTABLE_MESSAGE,
    );
    expect(await entriesOf(userId)).toEqual([
      expect.objectContaining({ units: 60 }),
    ]);
  });

  describe('products', () => {
    const product = {
      service: TRANSLATION_SERVICE,
      name: 'e2e package',
      units: 3_600,
      priceHalalas: 100,
    };

    it('accepts a pack and a monthly plan, active by default', async () => {
      const pack = await products.create({ ...product, type: 'pack' });
      const monthly = await products.create({ ...product, type: 'monthly' });

      expect(pack.toObject()).toMatchObject({
        type: 'pack',
        active: true,
        sortOrder: 0,
        version: 1,
      });
      expect(monthly.type).toBe('monthly');
    });

    it.each([
      ['units', 0],
      ['units', -60],
      ['units', 1.5],
      ['priceHalalas', 0],
      ['priceHalalas', -100],
      ['priceHalalas', 99.5],
    ])('refuses %s of %p', async (field, value) => {
      await expect(
        products.create({ ...product, type: 'pack', [field]: value }),
      ).rejects.toThrow(`${field} must be a whole number above 0`);
    });

    it('refuses a type other than pack or monthly', async () => {
      await expect(
        products.create({ ...product, type: 'yearly' as 'pack' }),
      ).rejects.toThrow(/not a valid enum value/);
    });

    it('allows one product per Apple product id, and many without one', async () => {
      await products.create({
        ...product,
        type: 'pack',
        appleProductId: 'e2e.minutes.60',
      });

      await expect(
        products.create({
          ...product,
          type: 'pack',
          appleProductId: 'e2e.minutes.60',
        }),
      ).rejects.toMatchObject({ code: 11000 });
      await products.create({ ...product, type: 'pack' });
      await products.create({ ...product, type: 'pack' });
    });
  });

  // Last: it checks everything the tests above wrote.
  it("adds up every subscription's entries to its balance", async () => {
    const totals = await entries.aggregate<{
      _id: Types.ObjectId;
      total: number;
    }>([{ $group: { _id: '$subscriptionId', total: { $sum: '$units' } } }]);
    const all = await records.find().lean();

    expect(all.length).toBeGreaterThan(5);
    expect(
      all.map((record) => ({
        id: String(record._id),
        balance: record.balanceUnits,
      })),
    ).toEqual(
      all.map((record) => ({
        id: String(record._id),
        balance:
          totals.find((t) => t._id.equals(record._id))?.total ?? Number.NaN,
      })),
    );
    expect(totals).toHaveLength(all.length);
  });
});
