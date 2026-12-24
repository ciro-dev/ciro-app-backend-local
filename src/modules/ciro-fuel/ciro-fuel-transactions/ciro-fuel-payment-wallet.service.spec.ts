import { ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import {
  AccountFrozenError,
  InsufficientBalanceError,
  LedgerInvariantError,
} from '../../wallet/ledger.errors';
import type { LedgerEntriesRepository } from '../../wallet/repositories/ledger-entries.repository';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import type { WalletService } from '../../wallet/wallet.service';
import {
  CiroFuelPaymentWalletService,
  FuelPaymentRejectedException,
} from './ciro-fuel-payment-wallet.service';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';

describe('CiroFuelPaymentWalletService', () => {
  const ownerId = new Types.ObjectId();
  const ownerAccount = { _id: ownerId };
  const settlementAccountId = new Types.ObjectId();
  const transactionId = 'c0a80123-4567-489a-9abc-123456789012';
  const amountHalalas = 1234;
  const session = {} as ClientSession;
  let ledgerEntries: Map<string, Record<string, unknown>>;
  let wallet: {
    getSystemAccount: jest.Mock;
    getOrCreateUserWallet: jest.Mock;
    runInTransaction: jest.Mock;
    transfer: jest.Mock;
  };
  let entries: { findByIdempotencyKey: jest.Mock };
  let service: CiroFuelPaymentWalletService;

  beforeEach(() => {
    ledgerEntries = new Map();
    wallet = {
      getSystemAccount: jest.fn().mockResolvedValue(settlementAccountId),
      getOrCreateUserWallet: jest.fn().mockResolvedValue(ownerAccount),
      runInTransaction: jest.fn(
        (fn: (session: ClientSession) => Promise<unknown>) => fn(session),
      ),
      transfer: jest.fn((input) => {
        const entry = {
          type: input.type,
          debitAccountId: input.fromAccountId,
          creditAccountId: input.toAccountId,
          amountHalalas: input.amountHalalas,
        };
        ledgerEntries.set(input.idempotencyKey, entry);
        return Promise.resolve({ entry, replayed: false });
      }),
    };
    entries = {
      findByIdempotencyKey: jest.fn((key: string) =>
        Promise.resolve(ledgerEntries.get(key) ?? null),
      ),
    };
    service = new CiroFuelPaymentWalletService(
      wallet as unknown as WalletService,
      entries as unknown as LedgerEntriesRepository,
    );
  });

  it('moves funds into fuel_settlement with an attempt-specific purchase', async () => {
    await expect(
      service.reservePayment(
        '507f1f77bcf86cd799439011',
        transactionId,
        amountHalalas,
        1,
      ),
    ).resolves.toEqual({ attempt: 1 });

    expect(wallet.transfer).toHaveBeenCalledWith(
      {
        type: EntryType.PURCHASE,
        fromAccountId: ownerId,
        toAccountId: settlementAccountId,
        amountHalalas,
        idempotencyKey: `ciro-fuel-payment:${transactionId}:purchase:1`,
        initiator: { kind: 'system' },
      },
      session,
    );
    expect(wallet.getSystemAccount).toHaveBeenCalledWith('fuel_settlement');
  });

  it('uses fuel’s own account in every step, never the kids’ card account', async () => {
    const owner = ownerId.toString();
    const released = 'c0a80123-4567-489a-9abc-000000000002';
    await service.reservePayment(owner, transactionId, amountHalalas, 1);
    await service.settlePayment(owner, transactionId, amountHalalas, 1);
    await service.reservePayment(owner, released, amountHalalas, 1);
    await service.releasePayment(owner, released, amountHalalas, 1);
    await service.releaseActiveHold(owner, released, amountHalalas, 1);

    expect(wallet.getSystemAccount.mock.calls).toEqual(
      Array.from({ length: 5 }, () => ['fuel_settlement']),
    );
  });

  // Payment task 4: open fuel payments are finished before the change ships.
  it('refuses a hold posted to another account, such as card_settlement before the change', async () => {
    ledgerEntries.set(`ciro-fuel-payment:${transactionId}:purchase:1`, {
      type: EntryType.PURCHASE,
      debitAccountId: ownerId,
      creditAccountId: new Types.ObjectId(),
      amountHalalas,
    });

    await expect(
      service.settlePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      ),
    ).rejects.toThrow(
      new ConflictException(
        'Fuel payment ledger entry does not match the requested operation',
      ),
    );
    await expect(
      service.releasePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      ),
    ).rejects.toThrow(ConflictException);
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('reuses an unreleased hold when a claimed payment is recovered', async () => {
    await service.reservePayment(
      ownerId.toString(),
      transactionId,
      amountHalalas,
      1,
    );

    await expect(
      service.reservePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        2,
      ),
    ).resolves.toEqual({ attempt: 1 });
    expect(wallet.transfer).toHaveBeenCalledTimes(1);
  });

  it('reverses a failed attempt and creates a new purchase on retry', async () => {
    await service.reservePayment(
      ownerId.toString(),
      transactionId,
      amountHalalas,
      1,
    );
    await service.releasePayment(
      ownerId.toString(),
      transactionId,
      amountHalalas,
      1,
    );
    await service.reservePayment(
      ownerId.toString(),
      transactionId,
      amountHalalas,
      2,
    );

    expect(wallet.transfer.mock.calls.map(([input]) => input.type)).toEqual([
      EntryType.PURCHASE,
      EntryType.PURCHASE_REVERSAL,
      EntryType.PURCHASE,
    ]);
  });

  it('maps insufficient ledger funds to the fuel payment business error', async () => {
    wallet.transfer.mockRejectedValue(new InsufficientBalanceError(ownerId));

    await expect(
      service.reservePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      ),
    ).rejects.toThrow('Insufficient wallet balance');
  });

  it.each([
    [new AccountFrozenError(ownerId), PaymentFailureReason.WALLET_FROZEN],
    [
      new LedgerInvariantError('negative balance'),
      PaymentFailureReason.LEDGER_REJECTED,
    ],
  ])('maps %p to a rejection with reason %s', async (ledgerError, reason) => {
    wallet.transfer.mockRejectedValue(ledgerError);

    const error: unknown = await service
      .reservePayment(ownerId.toString(), transactionId, amountHalalas, 1)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FuelPaymentRejectedException);
    expect((error as FuelPaymentRejectedException).reason).toBe(reason);
  });

  it('rethrows other errors unchanged', async () => {
    const mongoError = new Error('connection reset');
    wallet.transfer.mockRejectedValue(mongoError);

    await expect(
      service.reservePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      ),
    ).rejects.toBe(mongoError);
  });

  describe('releaseActiveHold', () => {
    it('returns false when no attempt ever held funds', async () => {
      await expect(
        service.releaseActiveHold(
          ownerId.toString(),
          transactionId,
          amountHalalas,
          3,
        ),
      ).resolves.toBe(false);
      expect(wallet.transfer).not.toHaveBeenCalled();
    });

    it('reverses the hold of an older attempt that is still active', async () => {
      await service.reservePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      );

      await expect(
        service.releaseActiveHold(
          ownerId.toString(),
          transactionId,
          amountHalalas,
          3,
        ),
      ).resolves.toBe(true);
      expect(wallet.transfer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: EntryType.PURCHASE_REVERSAL,
          idempotencyKey: `ciro-fuel-payment:${transactionId}:reversal:1`,
        }),
        session,
      );
    });

    it('returns false when the latest hold was already released', async () => {
      await service.reservePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      );
      await service.releasePayment(
        ownerId.toString(),
        transactionId,
        amountHalalas,
        1,
      );
      wallet.transfer.mockClear();

      await expect(
        service.releaseActiveHold(
          ownerId.toString(),
          transactionId,
          amountHalalas,
          2,
        ),
      ).resolves.toBe(false);
      expect(wallet.transfer).not.toHaveBeenCalled();
    });
  });
});
