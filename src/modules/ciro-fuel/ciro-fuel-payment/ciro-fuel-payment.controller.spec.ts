import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentStatus } from '../../payments/enums/payment-status.enum';
import { PaymentsService } from '../../payments/payments.service';
import { CiroFuelPaymentController } from './ciro-fuel-payment.controller';

describe('CiroFuelPaymentController', () => {
  const userId = '507f1f77bcf86cd799439011';
  const idempotencyKey = '5b0c1e6a-8a8d-4f5e-9d2b-1c7a1e2f3a4b';
  const req = { user: { userId } };
  // A full record: the answer must hold only the fields the app reads today.
  const payment = {
    _id: 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c',
    user: userId,
    purpose: 'wallet_top_up',
    provider: 'edfapay',
    idempotencyKey,
    orderId: '90f492bb-e1b1-4689-b011-27dc0d196b15',
    amountHalalas: 1250,
    status: PaymentStatus.PENDING,
    redirectUrl: 'https://pay.edfapay.com/merchant/checkout/s-1',
    providerTransactionId: 'edfapay-tx-1',
    providerStatus: 'Pending',
    failureReason: 'internal detail',
    payerEmail: 'user@example.test',
    gatewayIdHints: ['edfapay-tx-1'],
    reviewReason: 'handler_failed',
    lastCreditError: 'internal detail',
  };
  const checkoutResponse = {
    paymentId: payment._id,
    orderId: payment.orderId,
    amountHalalas: 1250,
    currency: 'SAR',
    status: 'pending',
    redirectUrl: payment.redirectUrl,
    providerTransactionId: 'edfapay-tx-1',
    providerStatus: 'Pending',
  };
  let payments: {
    start: jest.Mock;
    findForUser: jest.Mock;
    handleEdfaPayCallback: jest.Mock;
  };
  let controller: CiroFuelPaymentController;

  beforeEach(async () => {
    payments = {
      start: jest.fn().mockResolvedValue({
        paymentId: payment._id,
        status: payment.status,
        next: { kind: 'redirect', url: payment.redirectUrl },
        payment,
      }),
      findForUser: jest.fn().mockResolvedValue(payment),
      handleEdfaPayCallback: jest
        .fn()
        .mockResolvedValue({ status: 'processed' }),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CiroFuelPaymentController],
      providers: [{ provide: PaymentsService, useValue: payments }],
    }).compile();

    controller = module.get<CiroFuelPaymentController>(
      CiroFuelPaymentController,
    );
  });

  describe('POST checkout', () => {
    it('starts a wallet top-up and answers in the shape the app reads', async () => {
      await expect(
        controller.createCheckout(
          req,
          idempotencyKey,
          { amountHalalas: 1250, email: 'user@example.test' },
          '203.0.113.7',
        ),
      ).resolves.toStrictEqual(checkoutResponse);
      expect(payments.start).toHaveBeenCalledWith({
        userId,
        purpose: 'wallet_top_up',
        amountHalalas: 1250,
        idempotencyKey,
        email: 'user@example.test',
        payerIp: '203.0.113.7',
      });
    });

    it('leaves the email to the payments module when the app sends none', async () => {
      await controller.createCheckout(req, idempotencyKey, {
        amountHalalas: 1250,
      });

      expect(payments.start).toHaveBeenCalledWith(
        expect.objectContaining({ email: undefined }),
      );
    });
  });

  describe('GET :id', () => {
    it('answers with the user’s own top-up, in the same shape', async () => {
      await expect(
        controller.getPayment(req, payment._id),
      ).resolves.toStrictEqual(checkoutResponse);
      expect(payments.findForUser).toHaveBeenCalledWith(
        payment._id,
        userId,
        'wallet_top_up',
      );
    });

    it('answers 404 for a payment that is not a top-up of this user', async () => {
      payments.findForUser.mockRejectedValue(
        new NotFoundException('Payment order not found'),
      );

      await expect(controller.getPayment(req, 'other-id')).rejects.toThrow(
        new NotFoundException('Payment order not found'),
      );
    });

    // The app knows four statuses; the two new ones keep it on them.
    it.each([
      [PaymentStatus.INITIATING, 'initiating'],
      [PaymentStatus.PENDING, 'pending'],
      [PaymentStatus.COMPLETED, 'completed'],
      [PaymentStatus.FAILED, 'failed'],
      [PaymentStatus.NEEDS_REVIEW, 'pending'],
      [PaymentStatus.REFUNDED, 'failed'],
    ])('answers the status %s as %s', async (status, shown) => {
      payments.findForUser.mockResolvedValue({ ...payment, status });

      await expect(controller.getPayment(req, payment._id)).resolves.toEqual({
        ...checkoutResponse,
        status: shown,
      });
    });
  });

  describe('POST webhook (old path)', () => {
    it('passes the callback fields to the payments module', async () => {
      const fields = { order_id: payment.orderId, trans_id: 'edfapay-tx-1' };

      await expect(controller.handleWebhook(fields)).resolves.toEqual({
        status: 'processed',
      });
      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith(fields);
    });

    it('passes an empty object when the callback has no body', async () => {
      await controller.handleWebhook(
        undefined as unknown as Record<string, unknown>,
      );

      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith({});
    });
  });
});
