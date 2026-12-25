import type { HttpService } from '@nestjs/axios';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import { OpsAlertService } from '../src/common/ops-alert/ops-alert.service';
import { WalletTopUpHandler } from '../src/modules/ciro-fuel/ciro-fuel-payment/wallet-top-up.handler';
import { CiroFuelPaymentWalletService } from '../src/modules/ciro-fuel/ciro-fuel-transactions/ciro-fuel-payment-wallet.service';
import { PaymentStatus } from '../src/modules/payments/enums/payment-status.enum';
import { PaymentHandlerRegistry } from '../src/modules/payments/payment-handler';
import {
  PAYMENT_PROVIDERS,
  PaymentProvider,
  PaymentProviderSelector,
} from '../src/modules/payments/payment-provider';
import { PaymentRefundsService } from '../src/modules/payments/payment-refunds.service';
import { PaymentsAdminService } from '../src/modules/payments/payments-admin.service';
import {
  DEFAULT_PAYMENTS_CONFIG,
  PAYMENTS_CONFIG,
} from '../src/modules/payments/payments.config';
import { PaymentsRepository } from '../src/modules/payments/payments.repository';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { EdfaPayProvider } from '../src/modules/payments/providers/edfapay.provider';
import { MockPaymentProvider } from '../src/modules/payments/providers/mock.provider';
import {
  Payment,
  PaymentSchema,
} from '../src/modules/payments/schemas/payment.schema';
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
  SYSTEM_ACCOUNT_CODES,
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
import { startReplSet } from './helpers/replset';

/**
 * Payment task 4 on a real replica set: each service posts to its own
 * ledger account, and reconciliation stays clean. The modules are put
 * together by hand, without BullMQ, so no Redis is needed, and `.env` is
 * not read.
 */
describe('Ledger accounts per service (e2e)', () => {
  let replSet: MongoMemoryReplSet;
  let moduleRef: TestingModule;
  let wallet: WalletService;
  let payments: PaymentsService;
  let admin: PaymentsAdminService;
  let repository: PaymentsRepository;
  let fuel: CiroFuelPaymentWalletService;
  let reconciliation: ReconciliationService;
  let accounts: Model<LedgerAccountDocument>;
  const userId = new Types.ObjectId().toString();

  beforeAll(async () => {
    replSet = await startReplSet();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          // Wallet top-ups started here use the mock; one EdfaPay payment is
          // completed by hand below.
          load: [() => ({ PAYMENT_PROVIDER_WALLET_TOP_UP: 'mock' })],
        }),
        MongooseModule.forRoot(replSet.getUri()),
        MongooseModule.forFeature([
          { name: LedgerAccount.name, schema: LedgerAccountSchema },
          { name: LedgerEntry.name, schema: LedgerEntrySchema },
          {
            name: ReconciliationReport.name,
            schema: ReconciliationReportSchema,
          },
          { name: Payment.name, schema: PaymentSchema },
        ]),
      ],
      providers: [
        {
          provide: OpsAlertService,
          useValue: { alert: jest.fn().mockResolvedValue(undefined) },
        },
        LedgerHealthService,
        LedgerAccountsRepository,
        LedgerEntriesRepository,
        LedgerService,
        WalletService,
        ReconciliationService,
        PaymentHandlerRegistry,
        PaymentsRepository,
        // The real EdfaPay client: it is never asked to call EdfaPay here.
        {
          provide: EdfaPayProvider,
          useFactory: (config: ConfigService) =>
            new EdfaPayProvider({} as HttpService, config, {} as UsersService),
          inject: [ConfigService],
        },
        MockPaymentProvider,
        {
          provide: PAYMENT_PROVIDERS,
          useFactory: (...providers: PaymentProvider[]) => providers,
          inject: [EdfaPayProvider, MockPaymentProvider],
        },
        PaymentProviderSelector,
        { provide: PAYMENTS_CONFIG, useValue: DEFAULT_PAYMENTS_CONFIG },
        PaymentsService,
        PaymentRefundsService,
        PaymentsAdminService,
        WalletTopUpHandler,
        CiroFuelPaymentWalletService,
      ],
    }).compile();
    await moduleRef.init();

    wallet = moduleRef.get(WalletService);
    payments = moduleRef.get(PaymentsService);
    admin = moduleRef.get(PaymentsAdminService);
    repository = moduleRef.get(PaymentsRepository);
    fuel = moduleRef.get(CiroFuelPaymentWalletService);
    reconciliation = moduleRef.get(ReconciliationService);
    accounts = moduleRef.get(getModelToken(LedgerAccount.name));
  }, 120_000);

  afterAll(async () => {
    await moduleRef?.close();
    await replSet?.stop();
  });

  async function systemBalance(code: SystemAccountCode): Promise<number> {
    return wallet.getBalance(await wallet.getSystemAccount(code));
  }

  async function userBalance(): Promise<number> {
    const userWallet = await wallet.findUserWallet(userId);
    return userWallet?.balanceHalalas ?? 0;
  }

  it('creates every system account at startup, each once', async () => {
    const system = await accounts.find({ kind: 'system' }).lean();

    expect(system.map((a) => a.systemCode).sort()).toEqual(
      [...SYSTEM_ACCOUNT_CODES].sort(),
    );
    expect(system.every((a) => a.balanceHalalas === 0)).toBe(true);
  });

  it('posts a mock top-up from the test-money account', async () => {
    const result = await payments.start({
      userId,
      purpose: 'wallet_top_up',
      amountHalalas: 1_000,
      idempotencyKey: 'mock-top-up-1',
    });

    expect(result.status).toBe(PaymentStatus.COMPLETED);
    expect(result.payment.provider).toBe('mock');
    expect(await userBalance()).toBe(1_000);
    expect(await systemBalance('simulation_funding')).toBe(-1_000);
    expect(await systemBalance('gateway_clearing')).toBe(0);
    expect(await systemBalance('card_settlement')).toBe(0);
  });

  it('posts an EdfaPay top-up from gateway_clearing, and its refund back to it', async () => {
    const { payment } = await repository.create({
      id: randomUUID(),
      userId,
      purpose: 'wallet_top_up',
      amountHalalas: 2_500,
      provider: 'edfapay',
      idempotencyKey: 'edfapay-top-up-1',
      orderId: randomUUID(),
    });

    await expect(
      admin.complete(payment._id, 'Paid in the EdfaPay dashboard'),
    ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
    expect(await userBalance()).toBe(3_500);
    expect(await systemBalance('gateway_clearing')).toBe(-2_500);

    await expect(
      admin.recordRefund(payment._id, {
        amountHalalas: 1_000,
        providerReference: 'edfapay-refund-1',
        reason: 'The customer asked',
      }),
    ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
    expect(await userBalance()).toBe(2_500);
    expect(await systemBalance('gateway_clearing')).toBe(-1_500);
    expect(await systemBalance('simulation_funding')).toBe(-1_000);
    expect(await systemBalance('card_settlement')).toBe(0);
  });

  it('holds fuel payments in fuel_settlement, and releases them from it', async () => {
    const settled = randomUUID();
    await fuel.reservePayment(userId, settled, 700, 1);
    await fuel.settlePayment(userId, settled, 700, 1);

    const released = randomUUID();
    await fuel.reservePayment(userId, released, 300, 1);
    expect(await systemBalance('fuel_settlement')).toBe(1_000);
    await fuel.releasePayment(userId, released, 300, 1);

    expect(await userBalance()).toBe(1_800);
    expect(await systemBalance('fuel_settlement')).toBe(700);
    expect(await systemBalance('card_settlement')).toBe(0);
  });

  it('shows what each service took in, from the ledger alone', async () => {
    const balances = Object.fromEntries(
      (await accounts.find({ kind: 'system' }).lean()).map((a) => [
        a.systemCode,
        a.balanceHalalas,
      ]),
    );

    expect(balances).toEqual({
      gateway_clearing: -1_500,
      simulation_funding: -1_000,
      fuel_settlement: 700,
      card_settlement: 0,
      translation_revenue: 0,
      fuel_migration: 0,
      apple_clearing: 0,
      wallet_refund_holding: 0,
      bank_payouts: 0,
    });
    // Double entry: every halala is somewhere.
    const all = await accounts.find({}).lean();
    expect(all.reduce((sum, a) => sum + a.balanceHalalas, 0)).toBe(0);
  });

  it('keeps the reconciliation clean', async () => {
    const report = await reconciliation.run();

    expect(report.status).toBe('ok');
    expect(report.mismatches).toEqual([]);
    expect(report.accountsChecked).toBe(SYSTEM_ACCOUNT_CODES.length + 1);
  });
});
