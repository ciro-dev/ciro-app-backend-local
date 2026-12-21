import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import type { ClientSession } from 'mongoose';
import { TransactionsService } from '../../transactions/transactions.service';
import { TransactionType } from '../../transactions/enum/transaction-type.enum';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { UsersService } from '../../users/users.service';
import { CiroFuelPaymentRepository } from './ciro-fuel-payment.repository';
import { CiroFuelPaymentStatus } from './enums/ciro-fuel-payment-status.enum';
import {
  CiroFuelPaymentService,
  edfaPayWebhookSignature,
} from './ciro-fuel-payment.service';

describe('CiroFuelPaymentService', () => {
  const ownerId = '507f1f77bcf86cd799439011';
  const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
  const orderId = '90f492bb-e1b1-4689-b011-27dc0d196b15';
  const amountHalalas = 1250;
  const secret = 'test-webhook-secret';
  const rawBody = Buffer.from(
    JSON.stringify({
      orderId,
      transactionId: '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
      amount: '12.50',
      currencyCode: 682,
      status: 'Approved',
      type: 'Purchase',
    }),
  );
  const payment = {
    _id: paymentId,
    owner: ownerId,
    orderId,
    amountHalalas,
    status: CiroFuelPaymentStatus.INITIATING,
    redirectUrl: undefined,
  };
  let http: { post: jest.Mock };
  let config: { get: jest.Mock };
  let payments: {
    create: jest.Mock;
    findOwnedById: jest.Mock;
    findByOrderId: jest.Mock;
    markPending: jest.Mock;
    attachRedirectUrl: jest.Mock;
    markInitiationFailed: jest.Mock;
    markInitiationUncertain: jest.Mock;
    updateIntermediate: jest.Mock;
    markFailed: jest.Mock;
    markCompleted: jest.Mock;
  };
  let transactions: { create: jest.Mock };
  let wallet: {
    getSystemAccount: jest.Mock;
    getOrCreateUserWallet: jest.Mock;
    runInTransaction: jest.Mock;
    transfer: jest.Mock;
  };
  let users: { findById: jest.Mock };
  let service: CiroFuelPaymentService;

  beforeEach(() => {
    jest.clearAllMocks();
    http = {
      post: jest.fn().mockReturnValue(
        of({
          data: {
            code: 200,
            data: {
              redirectUrl:
                'https://app.edfapay.com/pay/checkout?sessionId=test',
            },
          },
        }),
      ),
    };
    config = {
      get: jest.fn((key: string) => {
        const values: Record<string, string> = {
          EDFAPAY_API_KEY: 'test-api-key',
          EDFAPAY_API_BASE_URL: 'https://app-api.edfapay.com/api/v1',
          EDFAPAY_SUCCESS_URL: 'https://client.test/payment/success',
          EDFAPAY_FAILURE_URL: 'https://client.test/payment/failure',
          EDFAPAY_WEBHOOK_SECRET: secret,
        };
        return values[key];
      }),
    };
    payments = {
      create: jest.fn().mockResolvedValue({ payment, created: true }),
      findOwnedById: jest.fn().mockResolvedValue(payment),
      findByOrderId: jest.fn().mockResolvedValue(payment),
      markPending: jest.fn().mockResolvedValue({
        ...payment,
        status: CiroFuelPaymentStatus.PENDING,
        redirectUrl: 'https://app.edfapay.com/pay/checkout?sessionId=test',
      }),
      attachRedirectUrl: jest.fn().mockResolvedValue(null),
      markInitiationFailed: jest.fn().mockResolvedValue(undefined),
      markInitiationUncertain: jest.fn().mockResolvedValue(undefined),
      updateIntermediate: jest.fn().mockResolvedValue(payment),
      markFailed: jest.fn().mockResolvedValue(payment),
      markCompleted: jest.fn().mockResolvedValue({
        ...payment,
        status: CiroFuelPaymentStatus.COMPLETED,
      }),
    };
    transactions = { create: jest.fn().mockResolvedValue({}) };
    wallet = {
      getSystemAccount: jest.fn().mockResolvedValue('settlement-account'),
      getOrCreateUserWallet: jest
        .fn()
        .mockResolvedValue({ _id: 'owner-wallet' }),
      runInTransaction: jest.fn(
        (fn: (session: ClientSession) => Promise<unknown>) =>
          fn({} as ClientSession),
      ),
      transfer: jest.fn().mockResolvedValue({}),
    };
    users = {
      findById: jest.fn().mockResolvedValue({
        _id: ownerId,
        name: 'Test User',
        email: 'user@example.test',
        phoneNumber: '+966500000000',
      }),
    };
    service = new CiroFuelPaymentService(
      http as unknown as HttpService,
      config as unknown as ConfigService,
      payments as unknown as CiroFuelPaymentRepository,
      transactions as unknown as TransactionsService,
      wallet as never,
      users as unknown as UsersService,
    );
  });

  it('creates a hosted checkout and records its application transaction', async () => {
    const result = await service.createCheckout(ownerId, 'request-key', {
      amountHalalas,
    });

    expect(http.post).toHaveBeenCalledWith(
      'https://app-api.edfapay.com/api/v1/payment-gateway/initiate',
      expect.objectContaining({
        orderId,
        amount: '12.50',
        currency: 'SAR',
        customerDetails: {
          name: 'Test User',
          email: 'user@example.test',
          phone: '+966500000000',
        },
        auth: 'N',
      }),
      expect.objectContaining({
        headers: { 'X-API-KEY': 'test-api-key' },
        timeout: 15_000,
      }),
    );
    expect(transactions.create).toHaveBeenCalledWith({
      type: TransactionType.CIRO_FUEL_PAYMENT,
      transaction: paymentId,
    });
    expect(result).toMatchObject({
      paymentId,
      orderId,
      amountHalalas,
      status: CiroFuelPaymentStatus.PENDING,
      redirectUrl: 'https://app.edfapay.com/pay/checkout?sessionId=test',
    });
  });

  it('preserves the redirect URL when the webhook completes before checkout returns', async () => {
    const redirectUrl = 'https://app.edfapay.com/pay/checkout?sessionId=test';
    payments.markPending.mockResolvedValue(null);
    payments.attachRedirectUrl.mockResolvedValue({
      ...payment,
      status: CiroFuelPaymentStatus.COMPLETED,
      redirectUrl,
    });

    const result = await service.createCheckout(ownerId, 'request-key', {
      amountHalalas,
    });

    expect(payments.attachRedirectUrl).toHaveBeenCalledWith(
      paymentId,
      redirectUrl,
    );
    expect(result).toMatchObject({
      status: CiroFuelPaymentStatus.COMPLETED,
      redirectUrl,
    });
  });

  it('credits the wallet once for a verified EdfaPay purchase callback', async () => {
    await expect(
      service.handleWebhook(rawBody, edfaPayWebhookSignature(rawBody, secret)),
    ).resolves.toEqual({ status: 'processed' });

    expect(wallet.transfer).toHaveBeenCalledWith(
      {
        type: EntryType.TOP_UP,
        fromAccountId: 'settlement-account',
        toAccountId: 'owner-wallet',
        amountHalalas,
        idempotencyKey: `edfapay-top-up:${paymentId}`,
        initiator: { kind: 'system' },
      },
      expect.anything(),
    );
    expect(payments.markCompleted).toHaveBeenCalledWith(
      paymentId,
      'Approved',
      '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
      expect.anything(),
    );
  });

  it('does not credit a duplicate success callback twice', async () => {
    await service.handleWebhook(
      rawBody,
      edfaPayWebhookSignature(rawBody, secret),
    );
    payments.findByOrderId.mockResolvedValue({
      ...payment,
      status: CiroFuelPaymentStatus.COMPLETED,
    });

    await service.handleWebhook(
      rawBody,
      edfaPayWebhookSignature(rawBody, secret),
    );

    expect(wallet.transfer).toHaveBeenCalledTimes(1);
  });

  it('rejects callbacks with an invalid signature', async () => {
    await expect(
      service.handleWebhook(rawBody, '0'.repeat(64)),
    ).rejects.toThrow('Invalid EdfaPay webhook signature');
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('does not credit pending callbacks', async () => {
    const pendingBody = Buffer.from(
      JSON.stringify({
        ...JSON.parse(rawBody.toString()),
        status: 'Pending',
      }),
    );

    await service.handleWebhook(
      pendingBody,
      edfaPayWebhookSignature(pendingBody, secret),
    );

    expect(payments.updateIntermediate).toHaveBeenCalledWith(
      paymentId,
      'Pending',
      '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('rejects a provider amount mismatch before crediting', async () => {
    const incorrectAmount = Buffer.from(
      JSON.stringify({
        ...JSON.parse(rawBody.toString()),
        amount: '12.49',
      }),
    );

    await expect(
      service.handleWebhook(
        incorrectAmount,
        edfaPayWebhookSignature(incorrectAmount, secret),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('does not mark an uncertain EdfaPay response as failed', async () => {
    http.post.mockReturnValueOnce(of({ data: { code: 200, data: {} } }));

    await expect(
      service.createCheckout(ownerId, 'request-key', { amountHalalas }),
    ).rejects.toThrow('Unable to confirm EdfaPay checkout initialization');

    expect(payments.markInitiationUncertain).toHaveBeenCalledWith(
      paymentId,
      'EdfaPay checkout response was invalid; awaiting provider notification',
    );
    expect(payments.markInitiationFailed).not.toHaveBeenCalled();
  });

  it('marks a definite EdfaPay client error as failed', async () => {
    const error = Object.assign(
      new Error('Request failed with status code 401'),
      {
        isAxiosError: true,
        response: { status: 401 },
        code: 'ERR_BAD_REQUEST',
      },
    );
    http.post.mockReturnValueOnce(throwError(() => error));

    await expect(
      service.createCheckout(ownerId, 'request-key', { amountHalalas }),
    ).rejects.toThrow('EdfaPay rejected checkout initialization');

    expect(payments.markInitiationFailed).toHaveBeenCalledWith(
      paymentId,
      'EdfaPay rejected checkout initialization with HTTP 401',
    );
    expect(payments.markInitiationUncertain).not.toHaveBeenCalled();
  });

  it('rejects a checkout idempotency key reused for another amount', async () => {
    payments.create.mockResolvedValue({
      payment: { ...payment, amountHalalas: amountHalalas + 1 },
      created: false,
    });

    await expect(
      service.createCheckout(ownerId, 'request-key', {
        amountHalalas: amountHalalas + 2,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(http.post).not.toHaveBeenCalled();
  });
});
