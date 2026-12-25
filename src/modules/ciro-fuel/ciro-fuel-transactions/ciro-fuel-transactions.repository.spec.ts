import { Model, Types } from 'mongoose';
import { ACTIVE_PAYMENT_VERIFICATION_STATUSES } from '../payment-verifications/consts/payment-verification.constants';
import { CiroFuelTransactionsRepository } from './ciro-fuel-transactions.repository';
import { TransactionStatus } from './enum/transaction-status.enum';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';
import type { CiroFuelTransactionDocument } from './schemas/ciro-fuel-transaction.schema';
import type { PaymentVerificationDocument } from '../payment-verifications/schemas/payment-verification.schema';

const transactionId = 'c0a80123-4567-489a-9abc-123456789012';

interface StoredTransaction {
  _id: string;
  status: TransactionStatus;
  paymentAttempt: number;
}

/**
 * One stored transaction; findOneAndUpdate matches on the fields a fenced
 * transition filters by (_id, status, paymentAttempt) and returns null
 * otherwise, like MongoDB.
 */
function fakeTransactionsModel(stored: StoredTransaction) {
  const findOneAndUpdate = jest.fn(
    (filter: Partial<StoredTransaction>, update: Record<string, unknown>) => {
      const matches = (Object.keys(filter) as (keyof StoredTransaction)[])
        .filter((key) => ['_id', 'status', 'paymentAttempt'].includes(key))
        .every((key) => filter[key] === stored[key]);
      const result = matches ? { ...stored, update } : null;
      return {
        lean: () => ({ exec: () => Promise.resolve(result) }),
      };
    },
  );
  return {
    model: {
      findOneAndUpdate,
    } as unknown as Model<CiroFuelTransactionDocument>,
    findOneAndUpdate,
  };
}

describe('CiroFuelTransactionsRepository', () => {
  const processing: StoredTransaction = {
    _id: transactionId,
    status: TransactionStatus.PROCESSING,
    paymentAttempt: 3,
  };

  function repositoryWith(stored: StoredTransaction) {
    const fake = fakeTransactionsModel(stored);
    const repository = new CiroFuelTransactionsRepository(
      fake.model,
      {} as Model<PaymentVerificationDocument>,
    );
    return { repository, findOneAndUpdate: fake.findOneAndUpdate };
  }

  describe('fenced transitions', () => {
    type Run = (
      repository: CiroFuelTransactionsRepository,
      attempt: number,
    ) => Promise<unknown>;
    const transitions: [string, Run][] = [
      [
        'markTransferSucceeded',
        (r, a) => r.markTransferSucceeded(transactionId, a, 'ref'),
      ],
      [
        'markPaymentCompleted',
        (r, a) => r.markPaymentCompleted(transactionId, a),
      ],
      [
        'markPaymentFailed',
        (r, a) =>
          r.markPaymentFailed(
            transactionId,
            a,
            PaymentFailureReason.MAX_ATTEMPTS,
          ),
      ],
      [
        'returnPaymentToPending',
        (r, a) => r.returnPaymentToPending(transactionId, a),
      ],
    ];

    it.each(transitions)(
      '%s filters on the claimed attempt',
      async (_name, run) => {
        const { repository, findOneAndUpdate } = repositoryWith(processing);

        await expect(run(repository, 3)).resolves.not.toBeNull();
        expect(findOneAndUpdate).toHaveBeenCalledWith(
          {
            _id: transactionId,
            status: TransactionStatus.PROCESSING,
            paymentAttempt: 3,
          },
          expect.any(Object),
          expect.objectContaining({ returnDocument: 'after' }),
        );
      },
    );

    it.each(transitions)(
      '%s returns null for a stale attempt',
      async (_name, run) => {
        const { repository } = repositoryWith(processing);

        await expect(run(repository, 2)).resolves.toBeNull();
      },
    );

    it.each(transitions)(
      '%s returns null once the transaction left PROCESSING',
      async (_name, run) => {
        const { repository } = repositoryWith({
          ...processing,
          status: TransactionStatus.COMPLETED,
        });

        await expect(run(repository, 3)).resolves.toBeNull();
      },
    );
  });

  it('records the failure reason', async () => {
    const { repository, findOneAndUpdate } = repositoryWith(processing);

    await repository.markPaymentFailed(
      transactionId,
      3,
      PaymentFailureReason.WALLET_FROZEN,
    );

    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({
      $set: {
        status: TransactionStatus.FAILED,
        failureReason: PaymentFailureReason.WALLET_FROZEN,
      },
      $unset: { paymentProcessingStartedAt: 1 },
    });
  });

  it('claims pending work or an expired lease and starts a new attempt', async () => {
    const { repository, findOneAndUpdate } = repositoryWith(processing);
    const staleBefore = new Date('2026-01-01T00:00:00.000Z');

    await repository.claimForPayment(transactionId, staleBefore);

    const [filter, update] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({
      _id: transactionId,
      $or: [
        { status: TransactionStatus.PENDING },
        {
          status: TransactionStatus.PROCESSING,
          paymentProcessingStartedAt: { $lt: staleBefore },
        },
        {
          status: TransactionStatus.PROCESSING,
          paymentProcessingStartedAt: { $exists: false },
        },
      ],
    });
    expect(update).toEqual({
      $set: {
        status: TransactionStatus.PROCESSING,
        paymentProcessingStartedAt: expect.any(Date),
      },
      $inc: { paymentAttempt: 1 },
    });
  });

  describe('what a user has open', () => {
    const userId = '507f1f77bcf86cd799439011';
    const since = new Date('2026-01-01T00:00:00.000Z');
    const party = {
      $or: [
        { driver: new Types.ObjectId(userId) },
        { carOwnerIdSnapshot: userId },
      ],
    };
    let transactions: { exists: jest.Mock; countDocuments: jest.Mock };
    let verifications: { exists: jest.Mock; find: jest.Mock };
    let repository: CiroFuelTransactionsRepository;

    const accepted = (count: number) =>
      verifications.find.mockReturnValue({
        lean: () => ({
          exec: () =>
            Promise.resolve(
              Array.from({ length: count }, () => ({
                _id: new Types.ObjectId(),
              })),
            ),
        }),
      });

    beforeEach(() => {
      transactions = {
        exists: jest.fn().mockResolvedValue(null),
        countDocuments: jest.fn().mockResolvedValue(0),
      };
      verifications = {
        exists: jest.fn().mockResolvedValue(null),
        find: jest.fn(),
      };
      accepted(0);
      repository = new CiroFuelTransactionsRepository(
        transactions as unknown as Model<CiroFuelTransactionDocument>,
        verifications as unknown as Model<PaymentVerificationDocument>,
      );
    });

    it('finds an open session as driver or as owner', async () => {
      await expect(repository.hasOpenSession(userId, since)).resolves.toBe(
        false,
      );
      expect(verifications.exists).toHaveBeenCalledWith({
        ...party,
        status: { $in: ACTIVE_PAYMENT_VERIFICATION_STATUSES },
        updatedAt: { $gte: since },
      });

      verifications.exists.mockResolvedValue({ _id: 'session' });
      await expect(repository.hasOpenSession(userId, since)).resolves.toBe(
        true,
      );
    });

    it('finds a payment that waits or is being paid', async () => {
      transactions.exists.mockResolvedValue({ _id: transactionId });

      await expect(repository.hasOpenPayment(userId, since)).resolves.toBe(
        true,
      );
      expect(transactions.exists).toHaveBeenCalledWith({
        $or: [
          { owner: new Types.ObjectId(userId) },
          { driver: new Types.ObjectId(userId) },
        ],
        status: {
          $in: [TransactionStatus.PENDING, TransactionStatus.PROCESSING],
        },
      });
    });

    it.each([
      [2, 1, true],
      [2, 2, false],
      [0, 0, false],
    ])(
      'with %i accepted sessions and %i transactions made, answers %s',
      async (sessions, made, expected) => {
        accepted(sessions);
        transactions.countDocuments.mockResolvedValue(made);

        await expect(repository.hasOpenPayment(userId, since)).resolves.toBe(
          expected,
        );
      },
    );
  });
});
