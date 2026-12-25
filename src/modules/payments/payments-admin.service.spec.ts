import { ConflictException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import type { UsersRepository } from '../users/users.repository';
import { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import { PaymentProviderSelector } from './payment-provider';
import { PaymentRefundsService } from './payment-refunds.service';
import { PaymentsAdminService } from './payments-admin.service';
import { PaymentsRepository } from './payments.repository';

const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const NOT_CREDITED = [
  PaymentStatus.INITIATING,
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
  PaymentStatus.NEEDS_REVIEW,
];

describe('PaymentsAdminService', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  // The ledger account of the payment's provider.
  const fundsAccountId = new Types.ObjectId();
  const base = {
    _id: paymentId,
    user: '507f1f77bcf86cd799439011',
    purpose: 'wallet_top_up',
    provider: 'edfapay',
    amountHalalas: 1250,
    status: PaymentStatus.COMPLETED,
    refunds: [] as { amountHalalas: number; providerReference: string }[],
  };
  const refund = {
    amountHalalas: 500,
    providerReference: 'refund-ref-1',
    reason: 'The customer asked',
  };
  let payments: {
    findById: jest.Mock;
    listByStatus: jest.Mock;
    addRefund: jest.Mock;
    completeByHand: jest.Mock;
  };
  let handler: {
    purpose: string;
    description: string;
    canStart: jest.Mock;
    onPaid: jest.Mock;
    onRefunded?: jest.Mock;
  };
  let registry: PaymentHandlerRegistry;
  let wallet: { runInTransaction: jest.Mock; getSystemAccount: jest.Mock };
  let providers: { ledgerAccountOf: jest.Mock };
  let admin: PaymentsAdminService;

  const withPayment = (overrides: Record<string, unknown> = {}) => {
    const payment = { ...base, ...overrides };
    payments.findById.mockResolvedValue(payment);
    return payment;
  };

  beforeEach(() => {
    payments = {
      findById: jest.fn().mockResolvedValue(base),
      listByStatus: jest.fn().mockResolvedValue([base]),
      addRefund: jest.fn(
        (_id: string, entry: object, _from: PaymentStatus[], full: boolean) =>
          Promise.resolve({
            ...base,
            status: full ? PaymentStatus.REFUNDED : base.status,
            refunds: [entry],
          }),
      ),
      completeByHand: jest
        .fn()
        .mockResolvedValue({ ...base, status: PaymentStatus.COMPLETED }),
    };
    handler = {
      purpose: 'wallet_top_up',
      description: 'Ciro wallet top-up',
      canStart: jest.fn().mockResolvedValue(undefined),
      onPaid: jest.fn().mockResolvedValue(undefined),
      onRefunded: jest.fn().mockResolvedValue(undefined),
    };
    registry = new PaymentHandlerRegistry();
    registry.register(handler as PaymentHandler);
    wallet = {
      runInTransaction: jest.fn(
        (fn: (session: ClientSession) => Promise<unknown>) => fn(session),
      ),
      getSystemAccount: jest.fn().mockResolvedValue(fundsAccountId),
    };
    providers = {
      ledgerAccountOf: jest.fn().mockReturnValue('gateway_clearing'),
    };
    // The refund rules live in PaymentRefundsService; the admin route uses
    // them as they are.
    admin = new PaymentsAdminService(
      payments as unknown as PaymentsRepository,
      registry,
      wallet as unknown as WalletService,
      new PaymentRefundsService(
        payments as unknown as PaymentsRepository,
        registry,
        wallet as unknown as WalletService,
        providers as unknown as PaymentProviderSelector,
        { alert: jest.fn() } as unknown as OpsAlertService,
      ),
    );
  });

  describe('list', () => {
    it.each([
      [50, 50],
      [0, 1],
      [500, 200],
    ])('asks for %i payments as %i', async (asked, used) => {
      await admin.list(PaymentStatus.NEEDS_REVIEW, asked);

      expect(payments.listByStatus).toHaveBeenCalledWith(
        PaymentStatus.NEEDS_REVIEW,
        used,
      );
    });
  });

  describe('recordRefund', () => {
    it('answers 404 for an unknown payment', async () => {
      payments.findById.mockResolvedValue(null);

      await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
        new NotFoundException('Payment not found'),
      );
    });

    it('answers a repeated refund with the payment, and records nothing', async () => {
      const payment = withPayment({
        refunds: [{ amountHalalas: 500, providerReference: 'refund-ref-1' }],
      });

      await expect(admin.recordRefund(paymentId, refund)).resolves.toBe(
        payment,
      );
      expect(payments.addRefund).not.toHaveBeenCalled();
      expect(handler.onRefunded).not.toHaveBeenCalled();
    });

    it('answers 409 for a payment refunded in full', async () => {
      withPayment({ status: PaymentStatus.REFUNDED });

      await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
        new ConflictException('The payment is already refunded in full'),
      );
    });

    it('answers 409 when the refunds would exceed the amount', async () => {
      withPayment({
        refunds: [{ amountHalalas: 1000, providerReference: 'earlier' }],
      });

      await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
        new ConflictException('The refunds would exceed the payment amount'),
      );
      expect(handler.onRefunded).not.toHaveBeenCalled();
    });

    describe('of a payment that was never credited', () => {
      it.each([
        PaymentStatus.PENDING,
        PaymentStatus.FAILED,
        PaymentStatus.NEEDS_REVIEW,
      ])(
        'records a full refund of a %s payment, and moves no money',
        async (status) => {
          withPayment({ status });

          await expect(
            admin.recordRefund(paymentId, { ...refund, amountHalalas: 1250 }),
          ).resolves.toMatchObject({ status: PaymentStatus.REFUNDED });
          expect(payments.addRefund).toHaveBeenCalledWith(
            paymentId,
            {
              ...refund,
              amountHalalas: 1250,
              recordedAt: expect.any(Date) as Date,
            },
            NOT_CREDITED,
            true,
          );
          expect(handler.onRefunded).not.toHaveBeenCalled();
          expect(wallet.runInTransaction).not.toHaveBeenCalled();
        },
      );

      it('answers 409 for a partial refund', async () => {
        withPayment({ status: PaymentStatus.NEEDS_REVIEW });

        await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
          new ConflictException(
            'A payment that was not completed is refunded in full only',
          ),
        );
        expect(payments.addRefund).not.toHaveBeenCalled();
      });

      it('answers with the payment when the same refund landed meanwhile', async () => {
        withPayment({ status: PaymentStatus.FAILED });
        payments.addRefund.mockResolvedValue(null);
        const landed = {
          ...base,
          status: PaymentStatus.REFUNDED,
          refunds: [{ amountHalalas: 1250, providerReference: 'refund-ref-1' }],
        };
        payments.findById
          .mockResolvedValueOnce({ ...base, status: PaymentStatus.FAILED })
          .mockResolvedValueOnce(landed);

        await expect(
          admin.recordRefund(paymentId, { ...refund, amountHalalas: 1250 }),
        ).resolves.toBe(landed);
      });

      it('answers 409 when the payment changed meanwhile', async () => {
        withPayment({ status: PaymentStatus.FAILED });
        payments.addRefund.mockResolvedValue(null);

        await expect(
          admin.recordRefund(paymentId, { ...refund, amountHalalas: 1250 }),
        ).rejects.toThrow(
          new ConflictException('The payment changed meanwhile; try again'),
        );
      });
    });

    describe('of a completed payment', () => {
      it('takes a partial refund back through the handler, in the same transaction', async () => {
        const current = withPayment();

        await expect(
          admin.recordRefund(paymentId, refund),
        ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
        expect(wallet.runInTransaction).toHaveBeenCalledTimes(1);
        expect(payments.findById).toHaveBeenLastCalledWith(paymentId, session);
        expect(providers.ledgerAccountOf).toHaveBeenCalledWith(current);
        expect(wallet.getSystemAccount).toHaveBeenCalledWith(
          'gateway_clearing',
        );
        // Back to the account the money arrived in.
        expect(handler.onRefunded).toHaveBeenCalledWith(
          current,
          500,
          'refund-ref-1',
          session,
          fundsAccountId,
        );
        expect(payments.addRefund).toHaveBeenCalledWith(
          paymentId,
          { ...refund, recordedAt: expect.any(Date) as Date },
          [PaymentStatus.COMPLETED],
          false,
          session,
        );
      });

      it('answers 409 UNKNOWN_PROVIDER, and moves no money, when the provider is gone', async () => {
        withPayment({ provider: 'retired' });
        providers.ledgerAccountOf.mockImplementation(() => {
          throw new PaymentHandlerRefusal(
            'UNKNOWN_PROVIDER',
            'This server has no payment provider "retired"',
          );
        });

        const error = await admin
          .recordRefund(paymentId, refund)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toEqual({
          message: 'This server has no payment provider "retired"',
          error: 'UNKNOWN_PROVIDER',
        });
        expect(wallet.runInTransaction).not.toHaveBeenCalled();
        expect(handler.onRefunded).not.toHaveBeenCalled();
      });

      it('marks the payment refunded when the refunds reach its amount', async () => {
        withPayment({
          refunds: [{ amountHalalas: 750, providerReference: 'earlier' }],
        });

        await expect(
          admin.recordRefund(paymentId, refund),
        ).resolves.toMatchObject({ status: PaymentStatus.REFUNDED });
        expect(payments.addRefund).toHaveBeenCalledWith(
          paymentId,
          expect.anything(),
          [PaymentStatus.COMPLETED],
          true,
          session,
        );
      });

      it('answers 409 for a purpose that cannot take a refund back', async () => {
        delete handler.onRefunded;

        await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
          new ConflictException(
            'A refund of a completed "wallet_top_up" payment cannot be recorded',
          ),
        );
        expect(payments.addRefund).not.toHaveBeenCalled();
      });

      it('records nothing when the wallet holds less than the refund', async () => {
        const insufficient = new ConflictException({
          message: 'The wallet holds less than the refunded amount',
          error: 'INSUFFICIENT_BALANCE',
        });
        handler.onRefunded?.mockRejectedValue(insufficient);

        await expect(admin.recordRefund(paymentId, refund)).rejects.toBe(
          insufficient,
        );
        expect(payments.addRefund).not.toHaveBeenCalled();
      });

      it('answers 409 when the payment changed before the transaction', async () => {
        payments.findById
          .mockResolvedValueOnce(base)
          .mockResolvedValueOnce({ ...base, status: PaymentStatus.REFUNDED });

        await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
          new ConflictException('The payment changed meanwhile; try again'),
        );
        expect(handler.onRefunded).not.toHaveBeenCalled();
      });

      it('answers 409, so the transaction undoes the ledger move, when the record changed', async () => {
        payments.addRefund.mockResolvedValue(null);

        await expect(admin.recordRefund(paymentId, refund)).rejects.toThrow(
          new ConflictException('The payment changed meanwhile; try again'),
        );
        expect(handler.onRefunded).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('complete', () => {
    it('answers 404 for an unknown payment', async () => {
      payments.findById.mockResolvedValue(null);

      await expect(admin.complete(paymentId, 'checked')).rejects.toThrow(
        new NotFoundException('Payment not found'),
      );
    });

    it.each([PaymentStatus.COMPLETED, PaymentStatus.REFUNDED])(
      'answers 409 for a %s payment',
      async (status) => {
        withPayment({ status });

        await expect(admin.complete(paymentId, 'checked')).rejects.toThrow(
          new ConflictException(`The payment is already ${status}`),
        );
        expect(handler.onPaid).not.toHaveBeenCalled();
      },
    );

    it.each(NOT_CREDITED)(
      'credits a %s payment and completes it, in one transaction',
      async (status) => {
        const current = withPayment({ status });

        await expect(
          admin.complete(paymentId, 'Paid in the EdfaPay dashboard'),
        ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
        expect(payments.findById).toHaveBeenLastCalledWith(paymentId, session);
        expect(providers.ledgerAccountOf).toHaveBeenCalledWith(current);
        expect(wallet.getSystemAccount).toHaveBeenCalledWith(
          'gateway_clearing',
        );
        expect(handler.onPaid).toHaveBeenCalledWith(
          current,
          session,
          fundsAccountId,
        );
        expect(payments.completeByHand).toHaveBeenCalledWith(
          paymentId,
          'Paid in the EdfaPay dashboard',
          NOT_CREDITED,
          expect.any(Date),
          session,
        );
      },
    );

    it('answers 409 with the handler’s code when it refuses', async () => {
      withPayment({ status: PaymentStatus.NEEDS_REVIEW });
      handler.onPaid.mockRejectedValue(
        new PaymentHandlerRefusal('ACCOUNT_FROZEN', 'The wallet is frozen'),
      );

      const error = await admin
        .complete(paymentId, 'checked')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual({
        message: 'The wallet is frozen',
        error: 'ACCOUNT_FROZEN',
      });
      expect(payments.completeByHand).not.toHaveBeenCalled();
    });

    it('answers 409 ACCOUNT_DELETED, and credits nothing, when the user deleted their account', async () => {
      withPayment({ status: PaymentStatus.NEEDS_REVIEW });
      const users = { isDeleted: jest.fn().mockResolvedValue(true) };
      const withUsers = new PaymentsAdminService(
        payments as unknown as PaymentsRepository,
        registry,
        wallet as unknown as WalletService,
        {
          fundsAccount: jest.fn().mockResolvedValue(fundsAccountId),
        } as unknown as PaymentRefundsService,
        users as unknown as UsersRepository,
      );

      const error = await withUsers
        .complete(paymentId, 'checked')
        .catch((e: unknown) => e);

      expect((error as ConflictException).getResponse()).toMatchObject({
        error: 'ACCOUNT_DELETED',
      });
      expect(users.isDeleted).toHaveBeenCalledWith(base.user, session);
      expect(handler.onPaid).not.toHaveBeenCalled();
      expect(payments.completeByHand).not.toHaveBeenCalled();
    });

    it('answers 409 HANDLER_FAILED when crediting fails', async () => {
      withPayment({ status: PaymentStatus.NEEDS_REVIEW });
      handler.onPaid.mockRejectedValue(new Error('ledger down'));

      const error = await admin
        .complete(paymentId, 'checked')
        .catch((e: unknown) => e);

      expect((error as ConflictException).getResponse()).toEqual({
        message: 'The payment could not be credited: ledger down',
        error: 'HANDLER_FAILED',
      });
    });

    it('passes an HTTP error of the handler on as it is', async () => {
      withPayment({ status: PaymentStatus.NEEDS_REVIEW });
      const frozen = new ConflictException({
        message: 'frozen',
        error: 'ACCOUNT_FROZEN',
      });
      handler.onPaid.mockRejectedValue(frozen);

      await expect(admin.complete(paymentId, 'checked')).rejects.toBe(frozen);
    });

    it('answers 409 for a purpose with no handler', async () => {
      withPayment({
        status: PaymentStatus.NEEDS_REVIEW,
        purpose: 'retired_purpose',
      });

      await expect(admin.complete(paymentId, 'checked')).rejects.toThrow(
        new ConflictException(
          'No payment handler is registered for "retired_purpose"',
        ),
      );
    });

    it('answers 409 when the payment changed meanwhile', async () => {
      withPayment({ status: PaymentStatus.NEEDS_REVIEW });
      payments.completeByHand.mockResolvedValue(null);

      await expect(admin.complete(paymentId, 'checked')).rejects.toThrow(
        new ConflictException('The payment changed meanwhile; try again'),
      );
    });

    it('answers 409 UNKNOWN_PROVIDER, and moves no money, when the provider is gone', async () => {
      withPayment({ status: PaymentStatus.PENDING, provider: 'retired' });
      providers.ledgerAccountOf.mockImplementation(() => {
        throw new PaymentHandlerRefusal(
          'UNKNOWN_PROVIDER',
          'This server has no payment provider "retired"',
        );
      });

      const error = await admin
        .complete(paymentId, 'checked')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual({
        message: 'This server has no payment provider "retired"',
        error: 'UNKNOWN_PROVIDER',
      });
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(handler.onPaid).not.toHaveBeenCalled();
    });
  });
});
