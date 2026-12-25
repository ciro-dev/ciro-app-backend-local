import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import type { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import type { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
  type PaymentHandler,
} from './payment-handler';
import type { PaymentProviderSelector } from './payment-provider';
import {
  PaymentChangedMeanwhileError,
  PaymentRefundsService,
  refundedHalalas,
} from './payment-refunds.service';
import type { PaymentsRepository } from './payments.repository';
import type { PaymentDocument } from './schemas/payment.schema';

const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const AT = new Date('2026-12-20T10:00:00Z');

type Refund = {
  amountHalalas: number;
  providerReference: string;
  reversedAt?: Date;
};

const refund = (providerReference: string, more: Partial<Refund> = {}) => ({
  amountHalalas: 1500,
  providerReference,
  reason: 'Refunded by Apple',
  recordedAt: new Date('2026-12-19T10:00:00Z'),
  ...more,
});

describe('PaymentRefundsService', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  const fundsAccountId = new Types.ObjectId();
  const base = {
    _id: paymentId,
    orderId: 'order-1',
    user: '507f1f77bcf86cd799439011',
    purpose: 'translation_minutes',
    provider: 'apple',
    amountHalalas: 1500,
    status: PaymentStatus.REFUNDED,
    completedAt: new Date('2026-12-18T10:00:00Z'),
    refunds: [refund('apple-refund:t1:1')],
  };
  let payments: {
    findById: jest.Mock;
    addRefund: jest.Mock;
    reverseRefund: jest.Mock;
  };
  let handler: {
    purpose: string;
    description: string;
    canStart: jest.Mock;
    onPaid: jest.Mock;
    onRefunded: jest.Mock;
    onRefundReversed?: jest.Mock;
    afterRefunded?: jest.Mock;
  };
  let registry: PaymentHandlerRegistry;
  let wallet: { runInTransaction: jest.Mock; getSystemAccount: jest.Mock };
  let providers: { ledgerAccountOf: jest.Mock };
  let alert: jest.Mock;
  let refunds: PaymentRefundsService;

  const withPayment = (overrides: Record<string, unknown> = {}) => {
    const payment = { ...base, ...overrides };
    payments.findById.mockResolvedValue(payment);
    return payment;
  };

  beforeEach(() => {
    payments = {
      findById: jest.fn().mockResolvedValue(base),
      addRefund: jest.fn(),
      reverseRefund: jest.fn(
        (_id: string, reversal: { toStatus: PaymentStatus }) =>
          Promise.resolve({ ...base, status: reversal.toStatus }),
      ),
    };
    handler = {
      purpose: 'translation_minutes',
      description: 'Ciro translation minutes',
      canStart: jest.fn().mockResolvedValue(undefined),
      onPaid: jest.fn().mockResolvedValue(undefined),
      onRefunded: jest.fn().mockResolvedValue(undefined),
      onRefundReversed: jest.fn().mockResolvedValue(undefined),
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
      ledgerAccountOf: jest.fn().mockReturnValue('apple_clearing'),
    };
    alert = jest.fn().mockResolvedValue(undefined);
    refunds = new PaymentRefundsService(
      payments as unknown as PaymentsRepository,
      registry,
      wallet as unknown as WalletService,
      providers as unknown as PaymentProviderSelector,
      { alert } as unknown as OpsAlertService,
    );
  });

  describe('refundedHalalas', () => {
    it('counts only the refunds still in force', () => {
      expect(
        refundedHalalas({
          refunds: [
            refund('r1', { amountHalalas: 500, reversedAt: AT }),
            refund('r2', { amountHalalas: 300 }),
          ],
        } as unknown as PaymentDocument),
      ).toBe(300);
      expect(refundedHalalas({} as PaymentDocument)).toBe(0);
    });
  });

  describe('record', () => {
    it('refunds a payment again after its refund was reversed', async () => {
      withPayment({
        status: PaymentStatus.COMPLETED,
        refunds: [refund('apple-refund:t1:1', { reversedAt: AT })],
      });
      payments.addRefund.mockResolvedValue({
        ...base,
        status: PaymentStatus.REFUNDED,
      });

      await refunds.record(paymentId, {
        amountHalalas: 1500,
        providerReference: 'apple-refund:t1:2',
        reason: 'Refunded by Apple',
      });

      expect(handler.onRefunded).toHaveBeenCalledWith(
        expect.objectContaining({ _id: paymentId }),
        1500,
        'apple-refund:t1:2',
        session,
        fundsAccountId,
      );
      expect(payments.addRefund).toHaveBeenCalledWith(
        paymentId,
        expect.objectContaining({ providerReference: 'apple-refund:t1:2' }),
        [PaymentStatus.COMPLETED],
        true,
        session,
      );
    });

    it('answers a repeat with the payment, and changes nothing', async () => {
      const payment = withPayment();

      await expect(
        refunds.record(paymentId, {
          amountHalalas: 1500,
          providerReference: 'apple-refund:t1:1',
          reason: 'Refunded by Apple',
        }),
      ).resolves.toBe(payment);
      expect(handler.onRefunded).not.toHaveBeenCalled();
      expect(payments.addRefund).not.toHaveBeenCalled();
    });

    describe('what follows the refund', () => {
      const recorded = { ...base, status: PaymentStatus.REFUNDED };
      const input = {
        amountHalalas: 1500,
        providerReference: 'refund-1',
        reason: 'The customer asked',
      };

      beforeEach(() => {
        withPayment({ status: PaymentStatus.COMPLETED, refunds: [] });
        payments.addRefund.mockResolvedValue(recorded);
      });

      it('runs after the transaction, with the refunded payment', async () => {
        const order: string[] = [];
        wallet.runInTransaction.mockImplementation(
          async (fn: (session: ClientSession) => Promise<unknown>) => {
            const result = await fn(session);
            order.push('committed');
            return result;
          },
        );
        handler.afterRefunded = jest.fn(() => {
          order.push('afterRefunded');
          return Promise.resolve();
        });

        await refunds.record(paymentId, input);

        expect(order).toEqual(['committed', 'afterRefunded']);
        expect(handler.afterRefunded).toHaveBeenCalledWith(recorded);
      });

      it('never fails the refund, which is already recorded', async () => {
        const logged = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        handler.afterRefunded = jest
          .fn()
          .mockRejectedValue(new Error('push failed'));

        await expect(refunds.record(paymentId, input)).resolves.toBe(recorded);
        expect(logged).toHaveBeenCalledWith(
          expect.stringContaining('push failed'),
        );
        logged.mockRestore();
      });
    });
  });

  describe('reverseLatest', () => {
    it('answers 404 for an unknown payment', async () => {
      payments.findById.mockResolvedValue(null);

      await expect(refunds.reverseLatest(paymentId, AT)).rejects.toThrow(
        NotFoundException,
      );
    });

    it.each([
      ['no refund', []],
      ['only reversed refunds', [refund('r1', { reversedAt: AT })]],
    ])('answers null for a payment with %s', async (_why, list) => {
      withPayment({ status: PaymentStatus.COMPLETED, refunds: list });

      await expect(refunds.reverseLatest(paymentId, AT)).resolves.toBeNull();
      expect(handler.onRefundReversed).not.toHaveBeenCalled();
      expect(payments.reverseRefund).not.toHaveBeenCalled();
    });

    it('gives back what the handler took, and completes the payment again', async () => {
      withPayment();

      await expect(refunds.reverseLatest(paymentId, AT)).resolves.toMatchObject(
        { status: PaymentStatus.COMPLETED },
      );
      expect(handler.onRefundReversed).toHaveBeenCalledWith(
        expect.objectContaining({ _id: paymentId }),
        'apple-refund:t1:1',
        session,
        fundsAccountId,
      );
      expect(payments.reverseRefund).toHaveBeenCalledWith(
        paymentId,
        {
          providerReference: 'apple-refund:t1:1',
          at: AT,
          fromStatuses: [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED],
          toStatus: PaymentStatus.COMPLETED,
        },
        session,
      );
      expect(providers.ledgerAccountOf).toHaveBeenCalledWith(
        expect.objectContaining({ _id: paymentId }),
      );
      expect(alert).not.toHaveBeenCalled();
    });

    it('reverses the newest refund still in force', async () => {
      withPayment({
        refunds: [
          refund('r1', { amountHalalas: 500 }),
          refund('r2', { amountHalalas: 500 }),
          refund('r3', { amountHalalas: 500, reversedAt: AT }),
        ],
      });

      await refunds.reverseLatest(paymentId, AT);

      expect(handler.onRefundReversed).toHaveBeenCalledWith(
        expect.anything(),
        'r2',
        session,
        fundsAccountId,
      );
      expect(payments.reverseRefund).toHaveBeenCalledWith(
        paymentId,
        expect.objectContaining({ providerReference: 'r2' }),
        session,
      );
    });

    it('sends a payment that was never credited to review, with an alert', async () => {
      withPayment({ completedAt: undefined });
      payments.reverseRefund.mockResolvedValue({
        ...base,
        completedAt: undefined,
        status: PaymentStatus.NEEDS_REVIEW,
      });

      await expect(refunds.reverseLatest(paymentId, AT)).resolves.toMatchObject(
        { status: PaymentStatus.NEEDS_REVIEW },
      );
      expect(payments.reverseRefund).toHaveBeenCalledWith(paymentId, {
        providerReference: 'apple-refund:t1:1',
        at: AT,
        fromStatuses: [PaymentStatus.REFUNDED],
        toStatus: PaymentStatus.NEEDS_REVIEW,
        review: {
          reason: 'refund_reversed',
          note: expect.stringContaining('never credited') as string,
        },
      });
      expect(handler.onRefundReversed).not.toHaveBeenCalled();
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledWith(
        'PAYMENT_NEEDS_REVIEW',
        expect.stringContaining('never credited'),
        expect.objectContaining({
          paymentId,
          status: PaymentStatus.NEEDS_REVIEW,
          reason: 'refund_reversed',
        }),
      );
    });

    it('raises no alert when the review write missed', async () => {
      withPayment({ completedAt: undefined });
      payments.reverseRefund.mockResolvedValue(null);

      await expect(refunds.reverseLatest(paymentId, AT)).rejects.toThrow(
        PaymentChangedMeanwhileError,
      );
      expect(alert).not.toHaveBeenCalled();
    });

    it('answers 409, and changes nothing, for a purpose with no reversal', async () => {
      withPayment();
      delete handler.onRefundReversed;

      await expect(refunds.reverseLatest(paymentId, AT)).rejects.toThrow(
        ConflictException,
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(payments.reverseRefund).not.toHaveBeenCalled();
    });

    it('refuses when another change reversed the refund first', async () => {
      payments.findById.mockResolvedValueOnce(base).mockResolvedValueOnce({
        ...base,
        refunds: [refund('apple-refund:t1:1', { reversedAt: AT })],
      });

      await expect(refunds.reverseLatest(paymentId, AT)).rejects.toThrow(
        PaymentChangedMeanwhileError,
      );
      expect(handler.onRefundReversed).not.toHaveBeenCalled();
    });

    it('fails the transaction when the payment write missed', async () => {
      withPayment();
      payments.reverseRefund.mockResolvedValue(null);

      await expect(refunds.reverseLatest(paymentId, AT)).rejects.toThrow(
        PaymentChangedMeanwhileError,
      );
    });
  });

  describe('fundsAccount', () => {
    it("finds the ledger account of the payment's provider", async () => {
      await expect(
        refunds.fundsAccount(base as unknown as PaymentDocument),
      ).resolves.toBe(fundsAccountId);
      expect(wallet.getSystemAccount).toHaveBeenCalledWith('apple_clearing');
    });

    it('answers 409 for a provider this server does not have', async () => {
      providers.ledgerAccountOf.mockImplementation(() => {
        throw new PaymentHandlerRefusal('UNKNOWN_PROVIDER', 'No such provider');
      });

      await expect(
        refunds.fundsAccount(base as unknown as PaymentDocument),
      ).rejects.toMatchObject({
        status: 409,
        response: { message: 'No such provider', error: 'UNKNOWN_PROVIDER' },
      });
    });

    it('passes on any other failure', async () => {
      const failure = new Error('bug');
      providers.ledgerAccountOf.mockImplementation(() => {
        throw failure;
      });

      await expect(
        refunds.fundsAccount(base as unknown as PaymentDocument),
      ).rejects.toBe(failure);
    });
  });
});
