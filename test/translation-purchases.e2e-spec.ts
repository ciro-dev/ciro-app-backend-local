import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { Types, type Model } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import {
  Payment,
  PaymentDocument,
} from '../src/modules/payments/schemas/payment.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntryDocument,
} from '../src/modules/subscriptions/schemas/service-balance-entry.schema';
import {
  ServiceProductsService,
  type NewProductInput,
} from '../src/modules/subscriptions/service-products.service';
import { SubscriptionsService } from '../src/modules/subscriptions/subscriptions.service';
import { TranslationUsageEndReason } from '../src/modules/translation/schemas/translation-usage.schema';
import { BillingTickerService } from '../src/modules/translation/services/billing-ticker.service';
import { TranslationModule } from '../src/modules/translation/translation.module';
import { WalletService } from '../src/modules/wallet/wallet.service';
import { bootTestApp, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

interface Purchase {
  paymentId: string;
  status: string;
  next: { kind: string };
  remainingSeconds: number;
}

/** Task 10: buying minutes with the mock payment, as on staging. */
describe('Buying translation minutes (e2e)', () => {
  let t: TestApp;
  let products: ServiceProductsService;
  let entries: Model<ServiceBalanceEntryDocument>;
  let payments: Model<PaymentDocument>;
  const adminId = new Types.ObjectId().toHexString();

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }]),
        AuthModule,
        TranslationModule,
      ],
      env: {
        SMS_PROVIDER: 'none',
        PAYMENT_PROVIDER_TRANSLATION_MINUTES: 'mock',
      },
    });
    products = t.app.get(ServiceProductsService);
    entries = t.app.get(getModelToken(ServiceBalanceEntry.name));
    payments = t.app.get(getModelToken(Payment.name));
  }, 120_000);

  afterAll(async () => {
    delete process.env.PAYMENT_PROVIDER_TRANSLATION_MINUTES;
    await t?.close();
  });

  const http = () => request(t.app.getHttpServer());
  const add = (changes: Partial<NewProductInput> = {}) =>
    products.create(
      {
        service: 'translation',
        name: 'Test package',
        type: 'pack',
        units: 1800,
        priceHalalas: 900,
        ...changes,
      },
      adminId,
    );
  const buy = (
    user: TestUser,
    packageId: string,
    shownPriceHalalas: number,
    key: string = randomUUID(),
    more: object = {},
  ) =>
    http()
      .post('/translation/purchases')
      .set(user.auth)
      .set('Idempotency-Key', key)
      .send({ packageId, shownPriceHalalas, ...more });
  const list = async (user: TestUser, query = '') => {
    const response = await http()
      .get(`/translation/packages${query}`)
      .set(user.auth)
      .expect(200);
    return (response.body as { data: { packageId: string }[] }).data;
  };
  const answer = (response: { body: unknown }) =>
    (response.body as { data: Purchase }).data;
  const purchasesOf = (user: TestUser) =>
    entries
      .find({ userId: new Types.ObjectId(user.id), reason: 'purchase' })
      .lean();
  const systemBalance = async (
    code: 'simulation_funding' | 'translation_revenue',
  ) => {
    const wallet = t.app.get(WalletService);
    const account = await wallet.getAccount(
      await wallet.getSystemAccount(code),
    );
    return account?.balanceHalalas ?? 0;
  };

  it('lists what is for sale, in order', async () => {
    const user = await createUser(t.app);
    const second = await add({ name: 'Big', units: 7200, sortOrder: 2 });
    const first = await add({
      name: 'Small',
      sortOrder: 1,
      appleProductId: 'small.test',
    });
    await add({ name: 'Off', active: false });
    await add({ name: 'Monthly', type: 'monthly' });
    expect(await list(user)).toEqual([
      {
        packageId: first.id,
        name: 'Small',
        minutes: 30,
        priceHalalas: 900,
        appleProductId: 'small.test',
      },
      {
        packageId: second.id,
        name: 'Big',
        minutes: 120,
        priceHalalas: 900,
        appleProductId: null,
      },
    ]);
    expect((await list(user, '?platform=ios')).map((p) => p.packageId)).toEqual(
      [first.id],
    );
    await http().get('/translation/packages').expect(401);
    await http()
      .get('/translation/packages?platform=web')
      .set(user.auth)
      .expect(400);
  });

  it('adds the minutes once, however often the app sends the purchase', async () => {
    const user = await createUser(t.app);
    const product = await add();
    const before = [
      await systemBalance('simulation_funding'),
      await systemBalance('translation_revenue'),
    ];
    const key = randomUUID();

    const first = answer(await buy(user, product.id, 900, key).expect(200));
    expect(first).toEqual({
      paymentId: expect.any(String) as unknown as string,
      status: 'completed',
      next: { kind: 'none' },
      remainingSeconds: 1800,
    });
    for (let i = 0; i < 2; i++) {
      expect(answer(await buy(user, product.id, 900, key).expect(200))).toEqual(
        first,
      );
    }
    expect(await purchasesOf(user)).toEqual([
      expect.objectContaining({
        units: 1800,
        paymentId: first.paymentId,
        idempotencyKey: `purchase:${first.paymentId}`,
      }),
    ]);
    expect(await payments.countDocuments({ referenceId: product.id })).toBe(1);
    // Test money only: from simulation_funding, never from gateway_clearing.
    expect([
      await systemBalance('simulation_funding'),
      await systemBalance('translation_revenue'),
    ]).toEqual([before[0] - 900, before[1] + 900]);

    // A new key is a new purchase.
    expect(
      answer(await buy(user, product.id, 900).expect(200)).remainingSeconds,
    ).toBe(3600);
  });

  it('creates one payment for a double tap', async () => {
    const user = await createUser(t.app);
    const product = await add();
    const key = randomUUID();
    const taps = await Promise.all(
      [1, 2, 3].map(() => buy(user, product.id, 900, key)),
    );
    // A tap that comes while the first is starting is told so, and may retry.
    for (const tap of taps) expect([200, 409]).toContain(tap.status);
    expect(
      answer(await buy(user, product.id, 900, key).expect(200))
        .remainingSeconds,
    ).toBe(1800);
    expect(await purchasesOf(user)).toHaveLength(1);
  });

  it('charges nothing when the price or the package changed', async () => {
    const user = await createUser(t.app);
    const product = await add();
    const { version } = await products.update(
      product.id,
      { version: 1, priceHalalas: 1100 },
      adminId,
    );
    const refused = await buy(user, product.id, 900).expect(409);
    expect(JSON.stringify(refused.body)).toContain('price_changed');
    expect(
      answer(await buy(user, product.id, 1100).expect(200)).remainingSeconds,
    ).toBe(1800);

    await products.update(product.id, { version, active: false }, adminId);
    const gone = await buy(user, product.id, 1100).expect(409);
    expect(JSON.stringify(gone.body)).toContain('price_changed');
    expect(await purchasesOf(user)).toHaveLength(1);
    expect(await payments.countDocuments({ referenceId: product.id })).toBe(1);
  });

  it('refuses a request it cannot use', async () => {
    const user = await createUser(t.app);
    const product = await add();
    await buy(user, new Types.ObjectId().toHexString(), 900).expect(404);
    await buy(user, 'small', 900).expect(400);
    await buy(user, product.id, 0).expect(400);
    await buy(user, product.id, 900, 'tap-1').expect(400);
    await buy(user, product.id, 900, randomUUID(), { minutes: 999 }).expect(
      400,
    );
    await buy(user, product.id, 900, randomUUID(), { userId: adminId }).expect(
      400,
    );
    await http()
      .post('/translation/purchases')
      .set('Idempotency-Key', randomUUID())
      .send({ packageId: product.id, shownPriceHalalas: 900 })
      .expect(401);
    expect(await purchasesOf(user)).toEqual([]);
  });

  it('keeps the money, the minutes and the payment together', async () => {
    const user = await createUser(t.app);
    const product = await add();
    const revenue = await systemBalance('translation_revenue');
    const key = randomUUID();
    // The ledger is written last, so this undoes the minutes too.
    const transfer = jest
      .spyOn(t.app.get(WalletService), 'transfer')
      .mockRejectedValueOnce(new Error('failed'));
    await buy(user, product.id, 900, key).expect(500);
    transfer.mockRestore();
    expect(await purchasesOf(user)).toEqual([]);
    expect(await systemBalance('translation_revenue')).toBe(revenue);
    expect(
      await payments.findOne({ referenceId: product.id }).lean(),
    ).toMatchObject({ status: 'initiating', creditAttempts: 1 });
  });

  it('counts minutes bought during a call at once', async () => {
    const user = await createUser(t.app);
    const product = await add();
    await t.app.get(SubscriptionsService).grant({
      userId: user.id,
      service: 'translation',
      units: 2,
      reason: 'admin',
      idempotencyKey: `test:${user.id}`,
    });
    const onExhausted = jest.fn();
    const ticker = t.app.get(BillingTickerService);
    await ticker.start(
      {
        listenerId: user.id,
        roomId: 'room',
        speakerId: 's1',
        targetLanguage: 'en',
        service: 'call_captions',
        option: 'google-standard',
        mode: 'captions',
        usedFallback: () => false,
      },
      { onCreditsLow: jest.fn(), onExhausted },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(
      answer(await buy(user, product.id, 900).expect(200)).remainingSeconds,
    ).toBe(1801);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(onExhausted).not.toHaveBeenCalled();
    await ticker.stop(
      'room',
      's1',
      user.id,
      TranslationUsageEndReason.LEFT_CALL,
    );
  }, 20_000);

  it('offers nothing in production with the mock, and refuses it', async () => {
    const user = await createUser(t.app);
    const product = await add();
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(await list(user)).toEqual([]);
      await buy(user, product.id, 900).expect(503);
    } finally {
      process.env.NODE_ENV = nodeEnv;
    }
    expect(await purchasesOf(user)).toEqual([]);
  });
});
