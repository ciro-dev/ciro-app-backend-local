import { ConflictException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Model, Types } from 'mongoose';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { WalletModule } from '../src/modules/wallet/wallet.module';
import { WalletService } from '../src/modules/wallet/wallet.service';
import { LedgerEntriesRepository } from '../src/modules/wallet/repositories/ledger-entries.repository';
import {
  LedgerAccount,
  LedgerAccountDocument,
} from '../src/modules/wallet/schemas/ledger-account.schema';
import {
  EntryType,
  LedgerEntry,
  LedgerEntryDocument,
} from '../src/modules/wallet/schemas/ledger-entry.schema';
import {
  CiroFuelPaymentWalletService,
  InsufficientFuelWalletBalanceException,
} from '../src/modules/ciro-fuel/ciro-fuel-transactions/ciro-fuel-payment-wallet.service';
import { bootTestApp, TestApp } from './helpers/replset';

/**
 * Ciro Fuel payments on the shared ledger (replaces the legacy fuel wallet and
 * its migration script, removed in 0a789e5). Runs against a real replica set
 * so the hold / settle / release transactions behave as in production.
 */
describe('Ciro Fuel payments on the ledger (e2e)', () => {
  let t: TestApp;
  let wallet: WalletService;
  let payments: CiroFuelPaymentWalletService;
  let entries: LedgerEntriesRepository;
  let accountModel: Model<LedgerAccountDocument>;
  let entryModel: Model<LedgerEntryDocument>;
  let settlement: Types.ObjectId;
  let txSeq = 0;

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [OpsAlertModule, RedisModule, AuthModule, WalletModule],
      providers: [CiroFuelPaymentWalletService],
      override: (b) =>
        b.overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }),
    });
    wallet = t.app.get(WalletService);
    payments = t.app.get(CiroFuelPaymentWalletService);
    entries = t.app.get(LedgerEntriesRepository);
    accountModel = t.app.get(getModelToken(LedgerAccount.name));
    entryModel = t.app.get(getModelToken(LedgerEntry.name));
    settlement = await wallet.getSystemAccount('fuel_settlement');
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  /** A new owner whose user wallet holds `halalas`. */
  async function fundedOwner(halalas: number): Promise<string> {
    const ownerId = new Types.ObjectId().toString();
    const account = await wallet.getOrCreateUserWallet(ownerId);
    if (halalas > 0) {
      const funding = await wallet.getSystemAccount('simulation_funding');
      await wallet.runInTransaction((s) =>
        wallet.transfer(
          {
            type: EntryType.SIMULATED_FUNDING,
            fromAccountId: funding,
            toAccountId: account._id,
            amountHalalas: halalas,
            idempotencyKey: `fuel-e2e-seed:${ownerId}`,
            initiator: { kind: 'simulation' },
          },
          s,
        ),
      );
    }
    return ownerId;
  }

  const nextTx = () => `fuel-e2e-tx-${++txSeq}`;
  const balanceOf = async (ownerId: string) =>
    (await wallet.findUserWallet(ownerId))?.balanceHalalas ?? 0;
  const entriesFor = (txId: string) =>
    entryModel
      .find({ idempotencyKey: new RegExp(`^ciro-fuel-payment:${txId}:`) })
      .lean();

  it('reserve moves the amount from the user wallet to fuel settlement, once', async () => {
    const owner = await fundedOwner(10_000);
    const tx = nextTx();
    const settlementBefore = await wallet.getBalance(settlement);

    await expect(payments.reservePayment(owner, tx, 2_500, 1)).resolves.toEqual(
      { attempt: 1 },
    );
    expect(await balanceOf(owner)).toBe(7_500);
    expect(await wallet.getBalance(settlement)).toBe(settlementBefore + 2_500);

    // Replaying the same attempt (queue retry) writes nothing new.
    await expect(payments.reservePayment(owner, tx, 2_500, 1)).resolves.toEqual(
      { attempt: 1 },
    );
    expect(await balanceOf(owner)).toBe(7_500);
    expect(await entriesFor(tx)).toHaveLength(1);
  });

  it('a later attempt reuses a hold that is still active', async () => {
    const owner = await fundedOwner(5_000);
    const tx = nextTx();

    await payments.reservePayment(owner, tx, 1_000, 1);
    await expect(payments.reservePayment(owner, tx, 1_000, 2)).resolves.toEqual(
      { attempt: 1 },
    );
    expect(await balanceOf(owner)).toBe(4_000);
    expect(await entriesFor(tx)).toHaveLength(1);
  });

  it('settle confirms an active hold without moving money again', async () => {
    const owner = await fundedOwner(5_000);
    const tx = nextTx();

    await payments.reservePayment(owner, tx, 1_200, 1);
    await expect(
      payments.settlePayment(owner, tx, 1_200, 1),
    ).resolves.toBeUndefined();
    expect(await balanceOf(owner)).toBe(3_800);
    expect(await entriesFor(tx)).toHaveLength(1);
  });

  it('release refunds the hold, is idempotent, and blocks reusing that attempt', async () => {
    const owner = await fundedOwner(5_000);
    const tx = nextTx();

    await payments.reservePayment(owner, tx, 2_000, 1);
    await payments.releasePayment(owner, tx, 2_000, 1);
    expect(await balanceOf(owner)).toBe(5_000);

    await payments.releasePayment(owner, tx, 2_000, 1);
    expect(await balanceOf(owner)).toBe(5_000);
    const written = await entriesFor(tx);
    expect(written.map((e) => e.type).sort()).toEqual([
      EntryType.PURCHASE,
      EntryType.PURCHASE_REVERSAL,
    ]);

    await expect(payments.reservePayment(owner, tx, 2_000, 1)).rejects.toThrow(
      ConflictException,
    );
    await expect(payments.settlePayment(owner, tx, 2_000, 1)).rejects.toThrow(
      ConflictException,
    );
  });

  it('a new attempt after a release places a fresh hold', async () => {
    const owner = await fundedOwner(5_000);
    const tx = nextTx();

    await payments.reservePayment(owner, tx, 1_500, 1);
    await payments.releasePayment(owner, tx, 1_500, 1);
    await expect(payments.reservePayment(owner, tx, 1_500, 2)).resolves.toEqual(
      { attempt: 2 },
    );
    expect(await balanceOf(owner)).toBe(3_500);
    expect(await entriesFor(tx)).toHaveLength(3);
  });

  it('rejects a payment larger than the wallet and writes nothing', async () => {
    const owner = await fundedOwner(500);
    const tx = nextTx();

    await expect(payments.reservePayment(owner, tx, 501, 1)).rejects.toThrow(
      InsufficientFuelWalletBalanceException,
    );
    expect(await balanceOf(owner)).toBe(500);
    expect(await entriesFor(tx)).toHaveLength(0);
  });

  it('settle and release refuse when there is no hold', async () => {
    const owner = await fundedOwner(1_000);
    const tx = nextTx();

    await expect(payments.settlePayment(owner, tx, 100, 1)).rejects.toThrow(
      'Active fuel payment hold not found',
    );
    await expect(payments.releasePayment(owner, tx, 100, 1)).rejects.toThrow(
      'Active fuel payment hold not found',
    );
  });

  it('refuses a replay whose amount differs from the recorded hold', async () => {
    const owner = await fundedOwner(5_000);
    const tx = nextTx();

    await payments.reservePayment(owner, tx, 1_000, 1);
    await expect(payments.reservePayment(owner, tx, 1_001, 1)).rejects.toThrow(
      'Fuel payment ledger entry does not match the requested operation',
    );
    expect(await balanceOf(owner)).toBe(4_000);
  });

  it('runs every hold and release concurrently without breaking the ledger invariants', async () => {
    const owner = await fundedOwner(10_000);
    const txs = Array.from({ length: 8 }, () => nextTx());

    // 8 × 1_500 = 12_000 > 10_000: some holds must be refused.
    const results = await Promise.allSettled(
      txs.map((tx) => payments.reservePayment(owner, tx, 1_500, 1)),
    );
    const held = txs.filter((_, i) => results[i].status === 'fulfilled');
    for (const r of results) {
      if (r.status === 'rejected')
        expect(r.reason).toBeInstanceOf(InsufficientFuelWalletBalanceException);
    }
    expect(held).toHaveLength(6);
    expect(await balanceOf(owner)).toBe(10_000 - 6 * 1_500);

    await Promise.all(
      held.map((tx) => payments.releasePayment(owner, tx, 1_500, 1)),
    );
    expect(await balanceOf(owner)).toBe(10_000);

    const derived = await entries.derivedBalances();
    for (const acc of await accountModel.find({}).lean()) {
      expect(acc.balanceHalalas).toBe(derived.get(acc._id.toString()) ?? 0);
      if (acc.kind !== 'system')
        expect(acc.balanceHalalas).toBeGreaterThanOrEqual(0);
    }
  });
});
