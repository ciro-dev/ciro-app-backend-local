import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentStatus } from '../../payments/enums/payment-status.enum';
import { PaymentsService } from '../../payments/payments.service';
import type { RawWebhookRequest } from '../../payments/raw-webhook-body';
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
    redirectUrl: 'https://app.edfapay.com/pay/checkout?s=1',
    providerTransactionId: 'edfapay-tx-1',
    providerStatus: 'Pending',
    failureReason: 'internal detail',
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
    handleEdfaPayWebhook: jest.Mock;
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
      handleEdfaPayWebhook: jest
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
        controller.createCheckout(req, idempotencyKey, {
          amountHalalas: 1250,
          email: 'user@example.test',
        }),
      ).resolves.toStrictEqual(checkoutResponse);
      expect(payments.start).toHaveBeenCalledWith({
        userId,
        purpose: 'wallet_top_up',
        amountHalalas: 1250,
        idempotencyKey,
        email: 'user@example.test',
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
  });

  describe('POST webhook (old path)', () => {
    const signature = 'a'.repeat(64);

    it.each([
      ['the raw body', { rawBody: Buffer.from('{"a":1}'), body: {} }],
      ['a text body', { body: '{"a":1}' }],
      ['a buffer body', { body: Buffer.from('{"a":1}') }],
    ])('passes %s to the payments module', async (_label, request) => {
      await expect(
        controller.handleWebhook(
          request as unknown as RawWebhookRequest,
          signature,
        ),
      ).resolves.toEqual({ status: 'processed' });
      expect(payments.handleEdfaPayWebhook).toHaveBeenCalledWith(
        Buffer.from('{"a":1}'),
        signature,
      );
    });

    it('answers 400 when the body was parsed as JSON', () => {
      expect(() =>
        controller.handleWebhook(
          { body: { a: 1 } } as unknown as RawWebhookRequest,
          signature,
        ),
      ).toThrow(
        new BadRequestException(
          'EdfaPay webhook body must be received as raw text',
        ),
      );
      expect(payments.handleEdfaPayWebhook).not.toHaveBeenCalled();
    });
  });
});
