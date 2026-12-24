import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import type { ClientSession } from 'mongoose';
import { WalletTopUpHandler } from '../ciro-fuel/ciro-fuel-payment/wallet-top-up.handler';
import { UsersService } from '../users/users.service';
import { EntryType } from '../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import { PaymentHandler, PaymentHandlerRegistry } from './payment-handler';
import {
  PaymentProviderSelector,
  PaymentStartOutcome,
} from './payment-provider';
import { PaymentsRepository } from './payments.repository';
import { PaymentsService } from './payments.service';
import {
  EdfaPayProvider,
  EdfaPayWebhookEvent,
  edfaPayWebhookSignature,
} from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';

const ownerId = '507f1f77bcf86cd799439011';
const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const orderId = '90f492bb-e1b1-4689-b011-27dc0d196b15';
const providerTransactionId = '79c4f34b-781a-4a47-9c52-62ba4c99c8dc';
const amountHalalas = 1250;

function repositoryMock(payment: object) {
  return {
    create: jest.fn().mockResolvedValue({ payment, created: true }),
    findForUser: jest.fn().mockResolvedValue(payment),
    findByOrderId: jest.fn().mockResolvedValue(payment),
    markPending: jest.fn(),
    attachRedirectUrl: jest.fn().mockResolvedValue(null),
    markInitiationFailed: jest.fn().mockResolvedValue(undefined),
    markInitiationUncertain: jest.fn().mockResolvedValue(undefined),
    updateIntermediate: jest.fn().mockResolvedValue(payment),
    markFailed: jest.fn().mockResolvedValue(payment),
    markCompleted: jest.fn(),
  };
}

function walletMock(session: ClientSession) {
  return {
    getSystemAccount: jest.fn().mockResolvedValue('settlement-account'),
    getOrCreateUserWallet: jest.fn().mockResolvedValue({ _id: 'owner-wallet' }),
    runInTransaction: jest.fn(
      (fn: (session: ClientSession) => Promise<unknown>) => fn(session),
    ),
    transfer: jest.fn().mockResolvedValue({}),
  };
}

/** The ten cases of the old CiroFuelPaymentService, on the new module. */
describe('PaymentsService: wallet top-up with EdfaPay', () => {
  const secret = 'test-webhook-secret';
  const redirectUrl = 'https://app.edfapay.com/pay/checkout?sessionId=test';
  const rawBody = Buffer.from(
    JSON.stringify({
      orderId,
      transactionId: providerTransactionId,
      amount: '12.50',
      currencyCode: 682,
      status: 'Approved',
      type: 'Purchase',
    }),
  );
  const payment = {
    _id: paymentId,
    user: ownerId,
    purpose: 'wallet_top_up',
    provider: 'edfapay',
    orderId,
    amountHalalas,
    status: PaymentStatus.INITIATING,
    redirectUrl: undefined,
  };
  const startTopUp = (amount = amountHalalas) =>
    service.start({
      userId: ownerId,
      purpose: 'wallet_top_up',
      amountHalalas: amount,
      idempotencyKey: 'request-key',
    });
  let http: { post: jest.Mock };
  let payments: ReturnType<typeof repositoryMock>;
  let wallet: ReturnType<typeof walletMock>;
  let service: PaymentsService;

  beforeEach(() => {
    http = {
      post: jest
        .fn()
        .mockReturnValue(of({ data: { code: 200, data: { redirectUrl } } })),
    };
    const values: Record<string, string> = {
      EDFAPAY_API_KEY: 'test-api-key',
      EDFAPAY_API_BASE_URL: 'https://app-api.edfapay.com/api/v1',
      EDFAPAY_SUCCESS_URL: 'https://client.test/payment/success',
      EDFAPAY_FAILURE_URL: 'https://client.test/payment/failure',
      EDFAPAY_WEBHOOK_SECRET: secret,
    };
    const config = {
      get: jest.fn(
        (key: string, fallback?: unknown) => values[key] ?? fallback,
      ),
    } as unknown as ConfigService;
    payments = repositoryMock(payment);
    payments.markPending.mockResolvedValue({
      ...payment,
      status: PaymentStatus.PENDING,
      redirectUrl,
    });
    payments.markCompleted.mockResolvedValue({
      ...payment,
      status: PaymentStatus.COMPLETED,
    });
    wallet = walletMock({} as ClientSession);
    const users = {
      findById: jest.fn().mockResolvedValue({
        _id: ownerId,
        name: 'Test User',
        email: 'user@example.test',
        phoneNumber: '+966500000000',
      }),
    };

    const registry = new PaymentHandlerRegistry();
    new WalletTopUpHandler(
      registry,
      wallet as unknown as WalletService,
    ).onModuleInit();
    const edfaPay = new EdfaPayProvider(
      http as unknown as HttpService,
      config,
      users as unknown as UsersService,
    );
    const selector = new PaymentProviderSelector(
      [edfaPay, new MockPaymentProvider(config)],
      registry,
      config,
    );
    service = new PaymentsService(
      payments as unknown as PaymentsRepository,
      registry,
      selector,
      edfaPay,
      wallet as unknown as WalletService,
    );
  });

  it('creates a hosted checkout and records one payment for it', async () => {
    const result = await startTopUp();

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
    expect(payments.create).toHaveBeenCalledTimes(1);
    expect(payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: ownerId,
        purpose: 'wallet_top_up',
        provider: 'edfapay',
        amountHalalas,
        idempotencyKey: 'request-key',
      }),
    );
    expect(result).toMatchObject({
      paymentId,
      status: PaymentStatus.PENDING,
      next: { kind: 'redirect', url: redirectUrl },
      payment: { orderId, amountHalalas, redirectUrl },
    });
  });

  it('preserves the redirect URL when the webhook completes before checkout returns', async () => {
    payments.markPending.mockResolvedValue(null);
    payments.attachRedirectUrl.mockResolvedValue({
      ...payment,
      status: PaymentStatus.COMPLETED,
      redirectUrl,
    });

    const result = await startTopUp();

    expect(payments.attachRedirectUrl).toHaveBeenCalledWith(
      paymentId,
      redirectUrl,
    );
    expect(result).toMatchObject({
      status: PaymentStatus.COMPLETED,
      next: { kind: 'none' },
      payment: { redirectUrl },
    });
  });

  it('credits the wallet once for a verified EdfaPay purchase callback', async () => {
    await expect(
      service.handleEdfaPayWebhook(
        rawBody,
        edfaPayWebhookSignature(rawBody, secret),
      ),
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
      providerTransactionId,
      expect.anything(),
    );
  });

  it('does not credit a duplicate success callback twice', async () => {
    await service.handleEdfaPayWebhook(
      rawBody,
      edfaPayWebhookSignature(rawBody, secret),
    );
    payments.findByOrderId.mockResolvedValue({
      ...payment,
      status: PaymentStatus.COMPLETED,
    });

    await service.handleEdfaPayWebhook(
      rawBody,
      edfaPayWebhookSignature(rawBody, secret),
    );

    expect(wallet.transfer).toHaveBeenCalledTimes(1);
    expect(payments.markCompleted).toHaveBeenCalledTimes(1);
  });

  it('rejects callbacks with an invalid signature', async () => {
    await expect(
      service.handleEdfaPayWebhook(rawBody, '0'.repeat(64)),
    ).rejects.toThrow('Invalid EdfaPay webhook signature');
    expect(payments.findByOrderId).not.toHaveBeenCalled();
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('does not credit pending callbacks', async () => {
    const pendingBody = Buffer.from(
      JSON.stringify({ ...JSON.parse(rawBody.toString()), status: 'Pending' }),
    );

    await service.handleEdfaPayWebhook(
      pendingBody,
      edfaPayWebhookSignature(pendingBody, secret),
    );

    expect(payments.updateIntermediate).toHaveBeenCalledWith(
      paymentId,
      'Pending',
      providerTransactionId,
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('rejects a provider amount mismatch before crediting', async () => {
    const incorrectAmount = Buffer.from(
      JSON.stringify({ ...JSON.parse(rawBody.toString()), amount: '12.49' }),
    );

    await expect(
      service.handleEdfaPayWebhook(
        incorrectAmount,
        edfaPayWebhookSignature(incorrectAmount, secret),
      ),
    ).rejects.toThrow(
      new BadRequestException('EdfaPay payment amount does not match'),
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('does not mark an uncertain EdfaPay response as failed', async () => {
    http.post.mockReturnValueOnce(of({ data: { code: 200, data: {} } }));

    await expect(startTopUp()).rejects.toThrow(
      'Unable to confirm EdfaPay checkout initialization',
    );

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

    await expect(startTopUp()).rejects.toThrow(
      'EdfaPay rejected checkout initialization',
    );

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

    await expect(startTopUp(amountHalalas + 2)).rejects.toThrow(
      new ConflictException(
        'Idempotency key was already used with a different amount',
      ),
    );
    expect(http.post).not.toHaveBeenCalled();
  });
});

describe('PaymentsService', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  const basePayment = {
    _id: paymentId,
    user: ownerId,
    purpose: 'test_purchase',
    referenceId: 'product-1',
    provider: 'fake',
    orderId,
    amountHalalas,
    status: PaymentStatus.INITIATING,
  };
  const input = {
    userId: ownerId,
    purpose: 'test_purchase',
    referenceId: 'product-1',
    amountHalalas,
    idempotencyKey: 'request-key',
  };
  let calls: string[];
  let handler: { purpose: string; canStart: jest.Mock; onPaid: jest.Mock };
  let provider: { name: string; prepare: jest.Mock; start: jest.Mock };
  let selector: { select: jest.Mock };
  let edfaPay: { name: string; parseWebhook: jest.Mock };
  let payments: ReturnType<typeof repositoryMock>;
  let wallet: ReturnType<typeof walletMock>;
  let service: PaymentsService;

  const paidOutcome: PaymentStartOutcome = {
    kind: 'paid',
    providerStatus: 'paid',
    providerTransactionId: `mock-${paymentId}`,
  };
  const webhookEvent = (
    overrides: Partial<EdfaPayWebhookEvent> = {},
  ): EdfaPayWebhookEvent => ({
    orderId,
    providerTransactionId,
    providerStatus: 'Approved',
    amountHalalas,
    currency: 'SAR',
    outcome: 'paid',
    ...overrides,
  });

  beforeEach(() => {
    calls = [];
    const track =
      <T>(name: string, value: T) =>
      () => {
        calls.push(name);
        return Promise.resolve(value);
      };
    handler = {
      purpose: 'test_purchase',
      canStart: jest.fn(track('canStart', undefined)),
      onPaid: jest.fn(track('onPaid', undefined)),
    };
    provider = {
      name: 'fake',
      prepare: jest.fn(track('prepare', 'prepared')),
      start: jest.fn().mockResolvedValue(paidOutcome),
    };
    selector = {
      select: jest.fn(() => {
        calls.push('select');
        return provider;
      }),
    };
    edfaPay = {
      name: 'edfapay',
      parseWebhook: jest.fn(() => webhookEvent()),
    };
    payments = repositoryMock(basePayment);
    payments.create.mockImplementation(() => {
      calls.push('create');
      return Promise.resolve({ payment: basePayment, created: true });
    });
    payments.markPending.mockResolvedValue({
      ...basePayment,
      status: PaymentStatus.PENDING,
      redirectUrl: 'https://pay.test/page',
    });
    payments.markCompleted.mockImplementation(() => {
      calls.push('markCompleted');
      return Promise.resolve({
        ...basePayment,
        status: PaymentStatus.COMPLETED,
      });
    });
    wallet = walletMock(session);

    const registry = new PaymentHandlerRegistry();
    registry.register(handler as PaymentHandler);
    service = new PaymentsService(
      payments as unknown as PaymentsRepository,
      registry,
      selector as unknown as PaymentProviderSelector,
      edfaPay as unknown as EdfaPayProvider,
      wallet as unknown as WalletService,
    );
  });

  describe('start', () => {
    it('picks the provider, then asks the handler and the provider, before any record exists', async () => {
      await service.start({ ...input, platform: 'ios' });

      expect(calls.slice(0, 4)).toEqual([
        'select',
        'canStart',
        'prepare',
        'create',
      ]);
      expect(selector.select).toHaveBeenCalledWith('test_purchase', 'ios');
      expect(handler.canStart).toHaveBeenCalledWith(ownerId, 'product-1');
      expect(provider.prepare).toHaveBeenCalledWith({
        ...input,
        platform: 'ios',
      });
      expect(provider.start).toHaveBeenCalledWith(basePayment, 'prepared');
    });

    it('records the purpose, reference, provider and platform', async () => {
      await service.start({ ...input, platform: 'android' });

      expect(payments.create).toHaveBeenCalledWith({
        id: expect.any(String),
        userId: ownerId,
        purpose: 'test_purchase',
        referenceId: 'product-1',
        amountHalalas,
        provider: 'fake',
        platform: 'android',
        idempotencyKey: 'request-key',
        orderId: expect.any(String),
      });
      const [{ id, orderId: newOrderId }] = payments.create.mock.calls[0] as [
        { id: string; orderId: string },
      ];
      expect(newOrderId).not.toEqual(id);
    });

    it('creates nothing when the handler refuses', async () => {
      handler.canStart.mockRejectedValue(new ConflictException('frozen'));

      await expect(service.start(input)).rejects.toThrow('frozen');
      expect(provider.prepare).not.toHaveBeenCalled();
      expect(payments.create).not.toHaveBeenCalled();
    });

    it('creates nothing when the provider refuses', async () => {
      provider.prepare.mockRejectedValue(
        new ServiceUnavailableException('not configured'),
      );

      await expect(service.start(input)).rejects.toThrow('not configured');
      expect(payments.create).not.toHaveBeenCalled();
    });

    it('creates nothing when no provider is configured', async () => {
      selector.select.mockImplementation(() => {
        throw new ServiceUnavailableException('none');
      });

      await expect(service.start(input)).rejects.toThrow('none');
      expect(handler.canStart).not.toHaveBeenCalled();
      expect(payments.create).not.toHaveBeenCalled();
    });

    it('refuses a purpose with no handler', async () => {
      await expect(
        service.start({ ...input, purpose: 'unknown_purpose' }),
      ).rejects.toThrow(
        'No payment handler is registered for "unknown_purpose"',
      );
      expect(selector.select).not.toHaveBeenCalled();
      expect(payments.create).not.toHaveBeenCalled();
    });

    it('settles a payment the provider reports paid, in one transaction', async () => {
      const result = await service.start(input);

      expect(wallet.runInTransaction).toHaveBeenCalledTimes(1);
      expect(payments.findByOrderId).toHaveBeenCalledWith(orderId, session);
      expect(handler.onPaid).toHaveBeenCalledTimes(1);
      expect(handler.onPaid).toHaveBeenCalledWith(basePayment, session);
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'paid',
        `mock-${paymentId}`,
        session,
      );
      expect(calls.slice(-2)).toEqual(['onPaid', 'markCompleted']);
      expect(result).toMatchObject({
        paymentId,
        status: PaymentStatus.COMPLETED,
        next: { kind: 'none' },
      });
    });

    it('answers with the redirect page', async () => {
      provider.start.mockResolvedValue({
        kind: 'redirect',
        url: 'https://pay.test/page',
      });

      await expect(service.start(input)).resolves.toMatchObject({
        paymentId,
        status: PaymentStatus.PENDING,
        next: { kind: 'redirect', url: 'https://pay.test/page' },
      });
      expect(payments.markPending).toHaveBeenCalledWith(
        paymentId,
        'https://pay.test/page',
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('marks a refused payment failed and answers 502 with its id', async () => {
      provider.start.mockResolvedValue({
        kind: 'rejected',
        reason: 'stored reason',
        message: 'shown message',
      });

      const error = await service.start(input).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadGatewayException);
      expect((error as BadGatewayException).getResponse()).toEqual({
        message: 'shown message',
        paymentId,
      });
      expect(payments.markInitiationFailed).toHaveBeenCalledWith(
        paymentId,
        'stored reason',
      );
      expect(payments.markInitiationUncertain).not.toHaveBeenCalled();
    });

    it('keeps an unknown outcome pending and answers 502 with its id', async () => {
      provider.start.mockResolvedValue({
        kind: 'unknown',
        reason: 'stored reason',
        message: 'shown message',
      });

      const error = await service.start(input).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadGatewayException);
      expect((error as BadGatewayException).getResponse()).toEqual({
        message: 'shown message',
        paymentId,
      });
      expect(payments.markInitiationUncertain).toHaveBeenCalledWith(
        paymentId,
        'stored reason',
      );
      expect(payments.markInitiationFailed).not.toHaveBeenCalled();
    });

    it('answers a repeated key with the earlier payment, without the provider', async () => {
      payments.create.mockResolvedValue({
        payment: {
          ...basePayment,
          status: PaymentStatus.PENDING,
          redirectUrl: 'https://pay.test/page',
        },
        created: false,
      });

      await expect(service.start(input)).resolves.toMatchObject({
        paymentId,
        status: PaymentStatus.PENDING,
        next: { kind: 'redirect', url: 'https://pay.test/page' },
      });
      expect(provider.start).not.toHaveBeenCalled();
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('answers 409 for a repeated key while the first request still runs', async () => {
      payments.create.mockResolvedValue({
        payment: basePayment,
        created: false,
      });

      await expect(service.start(input)).rejects.toThrow(
        new ConflictException(
          'Checkout initialization is already in progress for this idempotency key',
        ),
      );
      expect(provider.start).not.toHaveBeenCalled();
    });

    it.each([
      ['another purpose', { purpose: 'wallet_top_up' }],
      ['another reference', { referenceId: 'product-2' }],
      ['no reference', { referenceId: undefined }],
    ])('answers 409 for a key used before with %s', async (_label, change) => {
      payments.create.mockResolvedValue({
        payment: { ...basePayment, ...change },
        created: false,
      });

      await expect(service.start(input)).rejects.toThrow(
        new ConflictException(
          'Idempotency key was already used for another payment',
        ),
      );
      expect(provider.start).not.toHaveBeenCalled();
    });
  });

  describe('settling', () => {
    it('does nothing for a payment that is already completed', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...basePayment,
        status: PaymentStatus.COMPLETED,
      });

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.COMPLETED,
      });
      expect(handler.onPaid).not.toHaveBeenCalled();
      expect(payments.markCompleted).not.toHaveBeenCalled();
    });

    it('answers 409 for a payment that has already failed', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...basePayment,
        status: PaymentStatus.FAILED,
      });

      await expect(service.start(input)).rejects.toThrow(
        new ConflictException('Payment order has already failed'),
      );
      expect(handler.onPaid).not.toHaveBeenCalled();
      expect(payments.markCompleted).not.toHaveBeenCalled();
    });

    it('answers 409 when another request completed or failed it first', async () => {
      payments.markCompleted.mockResolvedValue(null);

      await expect(service.start(input)).rejects.toThrow(
        new ConflictException('Payment state changed during settlement'),
      );
    });

    it('does not complete the payment when the handler fails', async () => {
      handler.onPaid.mockRejectedValue(new Error('ledger down'));

      await expect(service.start(input)).rejects.toThrow('ledger down');
      expect(payments.markCompleted).not.toHaveBeenCalled();
    });
  });

  describe('EdfaPay webhook', () => {
    const edfaPayPayment = { ...basePayment, provider: 'edfapay' };

    beforeEach(() => {
      payments.findByOrderId.mockResolvedValue(edfaPayPayment);
    });

    it('passes the raw body and signature to the EdfaPay provider', async () => {
      const body = Buffer.from('{}');

      await expect(
        service.handleEdfaPayWebhook(body, 'signature'),
      ).resolves.toEqual({ status: 'processed' });
      expect(edfaPay.parseWebhook).toHaveBeenCalledWith(body, 'signature');
      expect(handler.onPaid).toHaveBeenCalledWith(edfaPayPayment, session);
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'Approved',
        providerTransactionId,
        session,
      );
    });

    it('answers 404 for an unknown order', async () => {
      payments.findByOrderId.mockResolvedValue(null);

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(new NotFoundException('Payment order not found'));
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('answers 404 for a payment of another provider', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...basePayment,
        provider: 'mock',
      });

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(new NotFoundException('Payment order not found'));
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(payments.markFailed).not.toHaveBeenCalled();
    });

    it('refuses another currency', async () => {
      edfaPay.parseWebhook.mockReturnValue(webhookEvent({ currency: '840' }));

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(
        new BadRequestException('EdfaPay payment currency does not match'),
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('refuses an amount that is not a valid SAR amount', async () => {
      edfaPay.parseWebhook.mockReturnValue(
        webhookEvent({ amountHalalas: null }),
      );

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(
        new BadRequestException('EdfaPay payment amount does not match'),
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('marks a failed payment failed, without the handler', async () => {
      edfaPay.parseWebhook.mockReturnValue(
        webhookEvent({ outcome: 'failed', providerStatus: 'Declined' }),
      );

      await service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature');

      expect(payments.markFailed).toHaveBeenCalledWith(
        paymentId,
        'Declined',
        providerTransactionId,
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('refuses a status it does not know', async () => {
      edfaPay.parseWebhook.mockReturnValue(
        webhookEvent({ outcome: 'unsupported', providerStatus: 'Odd' }),
      );

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(
        new BadRequestException('Unsupported EdfaPay payment status'),
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.updateIntermediate).not.toHaveBeenCalled();
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('answers 409 when a success arrives for a failed payment', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        status: PaymentStatus.FAILED,
      });

      await expect(
        service.handleEdfaPayWebhook(Buffer.from('{}'), 'signature'),
      ).rejects.toThrow(
        new ConflictException('Payment order has already failed'),
      );
      expect(handler.onPaid).not.toHaveBeenCalled();
    });
  });

  describe('findForUser', () => {
    it('looks the payment up for the user and purpose', async () => {
      await expect(
        service.findForUser(paymentId, ownerId, 'test_purchase'),
      ).resolves.toBe(basePayment);
      expect(payments.findForUser).toHaveBeenCalledWith(
        paymentId,
        ownerId,
        'test_purchase',
      );
    });

    it('answers 404 when there is none', async () => {
      payments.findForUser.mockResolvedValue(null);

      await expect(service.findForUser(paymentId, ownerId)).rejects.toThrow(
        new NotFoundException('Payment order not found'),
      );
    });
  });
});
