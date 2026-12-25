import type { HttpService } from '@nestjs/axios';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request, { type Response } from 'supertest';
import type { App } from 'supertest/types';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { GlobalResponseInterceptor } from '../src/common/interceptors/global-response.interceptor';
import { OpsAlertService } from '../src/common/ops-alert/ops-alert.service';
import { JwtStrategy } from '../src/modules/auth/strategies/jwt.strategy';
import {
  APPLE_CONFIG,
  type AppleConfig,
} from '../src/modules/payments/apple/apple.config';
import { ApplePaymentProvider } from '../src/modules/payments/apple/apple.provider';
import { AppleTransactionsService } from '../src/modules/payments/apple/apple-transactions.service';
import {
  APPLE_VERIFIER,
  type AppleNotification,
  type AppleTransaction,
  type AppleVerifier,
} from '../src/modules/payments/apple/apple-verifier';
import { PaymentStatus } from '../src/modules/payments/enums/payment-status.enum';
import { PaymentHandlerRegistry } from '../src/modules/payments/payment-handler';
import {
  PAYMENT_PROVIDERS,
  PaymentProvider,
  PaymentProviderSelector,
} from '../src/modules/payments/payment-provider';
import { PaymentRefundsService } from '../src/modules/payments/payment-refunds.service';
import { PaymentsController } from '../src/modules/payments/payments.controller';
import {
  DEFAULT_PAYMENTS_CONFIG,
  PAYMENTS_CONFIG,
} from '../src/modules/payments/payments.config';
import { PaymentsRepository } from '../src/modules/payments/payments.repository';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { PaymentsSweepService } from '../src/modules/payments/payments-sweep.service';
import { PaymentsWebhookController } from '../src/modules/payments/payments-webhook.controller';
import { EdfaPayProvider } from '../src/modules/payments/providers/edfapay.provider';
import { MockPaymentProvider } from '../src/modules/payments/providers/mock.provider';
import {
  Payment,
  PaymentDocument,
  PaymentSchema,
} from '../src/modules/payments/schemas/payment.schema';
import {
  StoreAccountToken,
  StoreAccountTokenSchema,
} from '../src/modules/payments/schemas/store-account-token.schema';
import { StoreAccountTokensRepository } from '../src/modules/payments/store-account-tokens.repository';
import {
  ServiceBalanceEntry,
  ServiceBalanceEntryDocument,
} from '../src/modules/subscriptions/schemas/service-balance-entry.schema';
import { ServiceProductsService } from '../src/modules/subscriptions/service-products.service';
import { TRANSLATION_SERVICE } from '../src/modules/subscriptions/subscription-services';
import { SubscriptionsModule } from '../src/modules/subscriptions/subscriptions.module';
import { SubscriptionsService } from '../src/modules/subscriptions/subscriptions.service';
import { TranslationCreditsService } from '../src/modules/translation/services/translation-credits.service';
import { TranslationMinutesHandler } from '../src/modules/translation/services/translation-minutes.handler';
import { TranslationPackagesService } from '../src/modules/translation/services/translation-packages.service';
import { TranslationPackagesController } from '../src/modules/translation/translation-packages.controller';
import {
  Status,
  StatusSchema,
} from '../src/modules/status/schemas/status.schema';
import { User, UserSchema } from '../src/modules/users/schemas/user.schema';
import { UsersRepository } from '../src/modules/users/users.repository';
import type { UsersService } from '../src/modules/users/users.service';
import { LedgerHealthService } from '../src/modules/wallet/ledger-health.service';
import { LedgerService } from '../src/modules/wallet/ledger.service';
import { ReconciliationService } from '../src/modules/wallet/reconciliation.service';
import { LedgerAccountsRepository } from '../src/modules/wallet/repositories/ledger-accounts.repository';
import { LedgerEntriesRepository } from '../src/modules/wallet/repositories/ledger-entries.repository';
import {
  LedgerAccount,
  LedgerAccountDocument,
  LedgerAccountSchema,
  SystemAccountCode,
} from '../src/modules/wallet/schemas/ledger-account.schema';
import {
  LedgerEntry,
  LedgerEntrySchema,
} from '../src/modules/wallet/schemas/ledger-entry.schema';
import {
  ReconciliationReport,
  ReconciliationReportSchema,
} from '../src/modules/wallet/schemas/reconciliation-report.schema';
import { WalletService } from '../src/modules/wallet/wallet.service';
import { startReplSet, TEST_JWT_SECRET } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

const HOUR = 60 * 60 * 1000;

/**
 * Apple's signature is checked by Apple's library, and on a phone (a person
 * step). Here the signed data is plain JSON, so each case can say what
 * Apple sent.
 */
class FakeAppleVerifier implements AppleVerifier {
  verifyTransaction(signed: string): Promise<AppleTransaction> {
    return Promise.resolve(JSON.parse(signed) as AppleTransaction);
  }
  verifyNotification(signed: string): Promise<AppleNotification> {
    return Promise.resolve(JSON.parse(signed) as AppleNotification);
  }
}

interface Purchase {
  paymentId: string;
  status: string;
  next:
    | { kind: 'store'; storeProductId: string; accountToken: string }
    | { kind: 'none' };
  remainingSeconds: number;
}

const dataOf = <T>(response: Response): T =>
  (response.body as { data: T }).data;

/**
 * Payment task 7 on a real replica set: an iPhone buys translation minutes
 * through Apple. The real payments, subscriptions, ledger and translation
 * handler run. The modules are put together by hand, without BullMQ, so no
 * Redis is needed, and `.env` is not read.
 */
describe('Buying translation minutes through Apple (e2e)', () => {
  let replSet: MongoMemoryReplSet;
  let moduleRef: TestingModule;
  let app: INestApplication<App>;
  let appleConfig: AppleConfig;
  let alert: jest.Mock;
  let products: ServiceProductsService;
  let subscriptions: SubscriptionsService;
  let wallet: WalletService;
  let tokens: StoreAccountTokensRepository;
  let payments: Model<PaymentDocument>;
  let entries: Model<ServiceBalanceEntryDocument>;
  let accounts: Model<LedgerAccountDocument>;
  let pack: { id: string };
  const adminId = new Types.ObjectId().toHexString();
  const envBefore: Record<string, string | undefined> = {};
  let transactionCounter = 0;

  beforeAll(async () => {
    // ConfigService reads process.env first: pin what this test relies on.
    for (const [key, value] of Object.entries({
      JWT_SECRET: TEST_JWT_SECRET,
      NODE_ENV: 'test',
      PAYMENT_PROVIDER_TRANSLATION_MINUTES: 'mock',
      PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS: 'apple',
    })) {
      envBefore[key] = process.env[key];
      process.env[key] = value;
    }
    replSet = await startReplSet();
    alert = jest.fn().mockResolvedValue(undefined);
    // A case switches it to production.
    appleConfig = {
      bundleId: 'com.example.e2e',
      appAppleId: 1234567890,
      sandboxUserIds: new Set(),
      production: false,
      problems: [],
    };
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(replSet.getUri()),
        MongooseModule.forFeature([
          { name: User.name, schema: UserSchema },
          { name: Status.name, schema: StatusSchema },
          { name: LedgerAccount.name, schema: LedgerAccountSchema },
          { name: LedgerEntry.name, schema: LedgerEntrySchema },
          {
            name: ReconciliationReport.name,
            schema: ReconciliationReportSchema,
          },
          { name: Payment.name, schema: PaymentSchema },
          { name: StoreAccountToken.name, schema: StoreAccountTokenSchema },
        ]),
        PassportModule,
        SubscriptionsModule,
      ],
      controllers: [
        PaymentsController,
        PaymentsWebhookController,
        TranslationPackagesController,
      ],
      providers: [
        JwtStrategy,
        { provide: OpsAlertService, useValue: { alert } },
        LedgerHealthService,
        LedgerAccountsRepository,
        LedgerEntriesRepository,
        LedgerService,
        WalletService,
        ReconciliationService,
        PaymentHandlerRegistry,
        PaymentsRepository,
        StoreAccountTokensRepository,
        // The real EdfaPay client: it is never asked to call EdfaPay here.
        {
          provide: EdfaPayProvider,
          useFactory: (config: ConfigService) =>
            new EdfaPayProvider({} as HttpService, config, {} as UsersService),
          inject: [ConfigService],
        },
        MockPaymentProvider,
        { provide: APPLE_CONFIG, useValue: appleConfig },
        { provide: APPLE_VERIFIER, useClass: FakeAppleVerifier },
        ApplePaymentProvider,
        {
          provide: PAYMENT_PROVIDERS,
          useFactory: (...providers: PaymentProvider[]) => providers,
          inject: [EdfaPayProvider, MockPaymentProvider, ApplePaymentProvider],
        },
        PaymentProviderSelector,
        { provide: PAYMENTS_CONFIG, useValue: DEFAULT_PAYMENTS_CONFIG },
        PaymentsService,
        PaymentRefundsService,
        AppleTransactionsService,
        UsersRepository,
        PaymentsSweepService,
        // Without Redis: what is left is the balance, as no call runs here.
        {
          provide: TranslationCreditsService,
          useFactory: (service: SubscriptionsService) => ({
            remainingSeconds: async (userId: string) =>
              (await service.getBalance(userId, TRANSLATION_SERVICE))
                .balanceUnits,
          }),
          inject: [SubscriptionsService],
        },
        TranslationMinutesHandler,
        TranslationPackagesService,
      ],
    }).compile();

    app = moduleRef.createNestApplication<INestApplication<App>>();
    // The same pipe, interceptor and filter as `src/main.ts`.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalInterceptors(new GlobalResponseInterceptor());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.listen(0, '127.0.0.1');

    products = app.get(ServiceProductsService);
    subscriptions = app.get(SubscriptionsService);
    wallet = app.get(WalletService);
    tokens = app.get(StoreAccountTokensRepository);
    payments = app.get(getModelToken(Payment.name));
    entries = app.get(getModelToken(ServiceBalanceEntry.name));
    accounts = app.get(getModelToken(LedgerAccount.name));
    // The unique indexes must exist before the checks that rely on them.
    await payments.init();
    await app.get<Model<unknown>>(getModelToken(StoreAccountToken.name)).init();

    pack = await products.create(
      {
        service: TRANSLATION_SERVICE,
        name: '30 minutes',
        type: 'pack',
        units: 1_800,
        priceHalalas: 900,
        appleProductId: 'e2e.minutes.30',
      },
      adminId,
    );
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    alert.mockClear();
    appleConfig.production = false;
    appleConfig.sandboxUserIds = new Set();
    appleConfig.reviewPhoneNumber = undefined;
  });

  const http = () => request(app.getHttpServer());

  const buy = (user: TestUser, key: string = randomUUID(), body: object = {}) =>
    http()
      .post('/translation/purchases')
      .set(user.auth)
      .set('Idempotency-Key', key)
      .send({
        packageId: pack.id,
        shownPriceHalalas: 900,
        platform: 'ios',
        ...body,
      });

  /** A transaction as Apple signs it, for the user of `accountToken`. */
  const transaction = (
    accountToken: string,
    changes: Partial<AppleTransaction> = {},
  ): AppleTransaction => ({
    transactionId: `e2e-${++transactionCounter}`,
    productId: 'e2e.minutes.30',
    environment: 'Sandbox',
    appAccountToken: accountToken,
    type: 'Consumable',
    quantity: 1,
    price: 9_990,
    currency: 'SAR',
    ...changes,
  });

  const submit = (
    user: TestUser,
    signed: AppleTransaction,
    paymentId?: string,
  ) =>
    http()
      .post('/payments/apple/transactions')
      .set(user.auth)
      .send({ signedTransaction: JSON.stringify(signed), paymentId });

  const notify = (
    notificationType: string,
    signed: AppleTransaction,
    environment = signed.environment,
  ) =>
    http()
      .post('/payments/webhook/apple')
      .send({
        signedPayload: JSON.stringify({
          notificationType,
          notificationUUID: randomUUID(),
          environment,
          signedTransactionInfo: JSON.stringify(signed),
        }),
      })
      .expect(200)
      .then((response) =>
        expect(dataOf<object>(response)).toEqual({ status: 'received' }),
      );

  const balanceOf = async (user: TestUser) =>
    (await subscriptions.getBalance(user.id, TRANSLATION_SERVICE)).balanceUnits;
  const purchasesOf = (user: TestUser) =>
    entries
      .find({ userId: new Types.ObjectId(user.id), reason: 'purchase' })
      .lean();
  const paymentsOf = (user: TestUser) =>
    payments.find({ user: user.id }).sort({ createdAt: 1 }).lean();
  const systemBalance = async (code: SystemAccountCode) =>
    wallet.getBalance(await wallet.getSystemAccount(code));

  /** Starts a purchase on iPhone: the app then opens Apple's sheet. */
  const startOnIphone = async (user: TestUser, key?: string) => {
    const started = dataOf<Purchase>(await buy(user, key).expect(200));
    if (started.next.kind !== 'store') throw new Error('Expected a store step');
    return { ...started, next: started.next };
  };

  it('tells an iPhone to buy the Apple product, with one token per user', async () => {
    const user = await createUser(app);
    const key = randomUUID();

    const first = await startOnIphone(user, key);
    expect(first).toEqual({
      paymentId: expect.any(String) as string,
      status: 'pending',
      next: {
        kind: 'store',
        storeProductId: 'e2e.minutes.30',
        accountToken: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ) as string,
      },
      remainingSeconds: 0,
    });
    // A repeat of the request answers the same.
    expect(dataOf<Purchase>(await buy(user, key).expect(200))).toEqual(first);

    const second = await startOnIphone(user);
    expect(second.paymentId).not.toBe(first.paymentId);
    expect(second.next.accountToken).toBe(first.next.accountToken);
    const other = await startOnIphone(await createUser(app));
    expect(other.next.accountToken).not.toBe(first.next.accountToken);
  });

  it('adds the minutes once, however often the transaction comes', async () => {
    const user = await createUser(app);
    const started = await startOnIphone(user);
    const paid = transaction(started.next.accountToken);
    const funds = await systemBalance('simulation_funding');
    const revenue = await systemBalance('translation_revenue');

    const answer = dataOf<object>(
      await submit(user, paid, started.paymentId).expect(200),
    );
    expect(answer).toEqual({
      remainingSeconds: 1_800,
      paymentId: started.paymentId,
      status: 'completed',
    });
    expect(
      dataOf<object>(await submit(user, paid, started.paymentId).expect(200)),
    ).toEqual(answer);
    await notify('ONE_TIME_CHARGE', paid);

    expect(await balanceOf(user)).toBe(1_800);
    expect(await purchasesOf(user)).toHaveLength(1);
    expect(await paymentsOf(user)).toEqual([
      expect.objectContaining({
        _id: started.paymentId,
        status: PaymentStatus.COMPLETED,
        provider: 'apple',
        providerTransactionId: paid.transactionId,
        storeEnvironment: 'Sandbox',
        storePriceMilli: 9_990,
        storeCurrency: 'SAR',
      }),
    ]);
    // Sandbox money is test money: never apple_clearing.
    expect(await systemBalance('simulation_funding')).toBe(funds - 900);
    expect(await systemBalance('translation_revenue')).toBe(revenue + 900);
    // The purchase list shows it as bought.
    expect(
      dataOf<Purchase>(await buy(user, randomUUID()).expect(200))
        .remainingSeconds,
    ).toBe(1_800);
  });

  it('adds the minutes when only Apple reports them, and the app later gets the same answer', async () => {
    const user = await createUser(app);
    const started = await startOnIphone(user);
    const paid = transaction(started.next.accountToken);

    // The app closed during payment: only Apple's notification arrives.
    await notify('ONE_TIME_CHARGE', paid);
    expect(await balanceOf(user)).toBe(1_800);
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({
      status: PaymentStatus.COMPLETED,
      providerTransactionId: paid.transactionId,
    });

    // On the next launch, the app reports the transaction it finished.
    expect(dataOf<object>(await submit(user, paid).expect(200))).toEqual({
      remainingSeconds: 1_800,
      paymentId: started.paymentId,
      status: 'completed',
    });
    expect(await purchasesOf(user)).toHaveLength(1);
  });

  it('creates a payment for a transaction that has none, also after its payment expired', async () => {
    const user = await createUser(app);
    const token = await tokens.tokenFor(user.id);

    const direct = dataOf<{ paymentId: string; status: string }>(
      await submit(user, transaction(token)).expect(200),
    );
    expect(direct.status).toBe('completed');
    await expect(
      payments.findById(direct.paymentId).lean(),
    ).resolves.toMatchObject({
      referenceId: pack.id,
      amountHalalas: 900,
      purpose: 'translation_minutes',
      platform: 'ios',
    });

    // Ask to Buy: a parent approves a day later, after the payment expired.
    const started = await startOnIphone(user);
    await app.get(PaymentsSweepService).sweep(new Date(Date.now() + 25 * HOUR));
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({ status: PaymentStatus.FAILED });
    const approved = dataOf<{ paymentId: string; status: string }>(
      await submit(user, transaction(token), started.paymentId).expect(200),
    );
    expect(approved.status).toBe('completed');
    expect(approved.paymentId).not.toBe(started.paymentId);
    expect(await balanceOf(user)).toBe(3_600);
    expect(await purchasesOf(user)).toHaveLength(2);
  });

  it('still credits a paid transaction after Apple is turned off for new purchases', async () => {
    const user = await createUser(app);
    const token = await tokens.tokenFor(user.id);
    delete process.env.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS;
    try {
      await notify('ONE_TIME_CHARGE', transaction(token));
    } finally {
      process.env.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';
    }
    expect(await balanceOf(user)).toBe(1_800);
  });

  it('asks Apple to send again a refund that comes before its purchase', async () => {
    const user = await createUser(app);
    const token = await tokens.tokenFor(user.id);
    const paid = transaction(token);
    const refunded = { ...paid, revocationDate: 1_766_000_000_000 };
    const refund = () =>
      http()
        .post('/payments/webhook/apple')
        .send({
          signedPayload: JSON.stringify({
            notificationType: 'REFUND',
            environment: 'Sandbox',
            signedTransactionInfo: JSON.stringify(refunded),
          }),
        });

    await refund().expect(503);
    // Apple's retry of the purchase arrives, then the refund again.
    await notify('ONE_TIME_CHARGE', paid);
    expect(await balanceOf(user)).toBe(1_800);
    await refund().expect(200);
    expect(await balanceOf(user)).toBe(0);
  });

  it("refuses another user's transaction, and changes nothing", async () => {
    const owner = await createUser(app);
    const thief = await createUser(app);
    const started = await startOnIphone(owner);
    const paid = transaction(started.next.accountToken);

    await submit(thief, paid).expect(403);
    await submit(thief, transaction(randomUUID())).expect(422);

    expect(await balanceOf(thief)).toBe(0);
    expect(await balanceOf(owner)).toBe(0);
    expect(await paymentsOf(thief)).toEqual([]);
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({ status: PaymentStatus.PENDING });
    // Outside production an unknown token is a warning, not an alert.
    expect(alert).not.toHaveBeenCalled();
  });

  it('takes back what is left on a refund, and gives it back when Apple reverses it', async () => {
    const user = await createUser(app);
    const started = await startOnIphone(user);
    const paid = transaction(started.next.accountToken);
    await submit(user, paid, started.paymentId).expect(200);
    await subscriptions.consume({
      userId: user.id,
      service: TRANSLATION_SERVICE,
      units: 1_500,
      idempotencyKey: `usage:${user.id}:e2e`,
    });
    const funds = await systemBalance('simulation_funding');
    const revenue = await systemBalance('translation_revenue');

    const refunded = { ...paid, revocationDate: 1_766_000_000_000 };
    await notify('REFUND', refunded);
    await notify('REFUND', refunded);

    expect(await balanceOf(user)).toBe(0);
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refunds: [
        expect.objectContaining({
          amountHalalas: 900,
          providerReference: `apple-refund:${paid.transactionId}:1766000000000`,
        }),
      ],
    });
    expect(await systemBalance('simulation_funding')).toBe(funds + 900);
    expect(await systemBalance('translation_revenue')).toBe(revenue - 900);
    // A refunded transaction adds nothing when the app sends it again.
    await submit(user, refunded).expect(200);
    expect(await balanceOf(user)).toBe(0);

    await notify('REFUND_REVERSED', paid);
    await notify('REFUND_REVERSED', paid);

    expect(await balanceOf(user)).toBe(300);
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({
      status: PaymentStatus.COMPLETED,
      refunds: [expect.objectContaining({ reversedAt: expect.any(Date) })],
    });
    expect(await systemBalance('simulation_funding')).toBe(funds);
    expect(await systemBalance('translation_revenue')).toBe(revenue);
    expect(alert).not.toHaveBeenCalled();
  });

  it('takes sandbox money on production only from a test account, as test money', async () => {
    appleConfig.production = true;
    const tester = await createUser(app);
    const reviewer = await createUser(app);
    const user = await createUser(app);
    appleConfig.sandboxUserIds = new Set([tester.id]);
    appleConfig.reviewPhoneNumber = reviewer.phoneNumber;
    const testFunds = await systemBalance('simulation_funding');
    const appleFunds = await systemBalance('apple_clearing');

    const testerStart = await startOnIphone(tester);
    await submit(
      tester,
      transaction(testerStart.next.accountToken),
      testerStart.paymentId,
    ).expect(200);
    expect(await balanceOf(tester)).toBe(1_800);
    expect(await systemBalance('simulation_funding')).toBe(testFunds - 900);

    const reviewerStart = await startOnIphone(reviewer);
    await submit(reviewer, transaction(reviewerStart.next.accountToken)).expect(
      200,
    );
    expect(await balanceOf(reviewer)).toBe(1_800);

    const userStart = await startOnIphone(user);
    await submit(user, transaction(userStart.next.accountToken)).expect(403);
    expect(await balanceOf(user)).toBe(0);

    // Real money is counted in apple_clearing.
    await submit(
      user,
      transaction(userStart.next.accountToken, { environment: 'Production' }),
    ).expect(200);
    expect(await balanceOf(user)).toBe(1_800);
    expect(await systemBalance('apple_clearing')).toBe(appleFunds - 900);
  });

  it('fails a purchase with no transaction after a day, with no alert', async () => {
    const user = await createUser(app);
    const started = await startOnIphone(user);

    await app.get(PaymentsSweepService).sweep(new Date(Date.now() + 2 * HOUR));
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({ status: PaymentStatus.PENDING });

    await app.get(PaymentsSweepService).sweep(new Date(Date.now() + 25 * HOUR));
    await expect(
      payments.findById(started.paymentId).lean(),
    ).resolves.toMatchObject({ status: PaymentStatus.FAILED });
    expect(alert).not.toHaveBeenCalled();
  });

  it('shows the payer the payment, and no one else', async () => {
    const user = await createUser(app);
    const started = await startOnIphone(user);

    const response = await http()
      .get(`/payments/${started.paymentId}`)
      .set(user.auth)
      .expect(200);
    expect(dataOf<object>(response)).toEqual({
      paymentId: started.paymentId,
      purpose: 'translation_minutes',
      status: 'pending',
    });
    await http()
      .get(`/payments/${started.paymentId}`)
      .set((await createUser(app)).auth)
      .expect(404);
    await http().get(`/payments/${started.paymentId}`).expect(401);
  });

  it('answers a repeated Idempotency-Key with the first payment after a price change', async () => {
    const user = await createUser(app);
    const android = await products.create(
      {
        service: TRANSLATION_SERVICE,
        name: 'Android pack',
        type: 'pack',
        units: 600,
        priceHalalas: 500,
      },
      adminId,
    );
    const key = randomUUID();
    const body = {
      packageId: android.id,
      shownPriceHalalas: 500,
      platform: 'android',
    };
    const first = dataOf<Purchase>(await buy(user, key, body).expect(200));
    expect(first).toMatchObject({ status: 'completed', remainingSeconds: 600 });

    await products.update(
      android.id,
      { priceHalalas: 700, version: 1 },
      adminId,
    );

    expect(dataOf<Purchase>(await buy(user, key, body).expect(200))).toEqual(
      first,
    );
    const changed = await buy(user, randomUUID(), body).expect(409);
    expect(JSON.stringify(changed.body)).toContain('price_changed');
    // The key of this purchase cannot buy another package.
    await buy(user, key, { ...body, packageId: pack.id }).expect(409);
    expect(await balanceOf(user)).toBe(600);
  });

  it('keeps the ledger whole', async () => {
    const all = await accounts.find({}).lean();
    expect(all.reduce((sum, a) => sum + a.balanceHalalas, 0)).toBe(0);
    const report = await app.get(ReconciliationService).run();
    expect(report.status).toBe('ok');
    expect(report.mismatches).toEqual([]);
  });
});
