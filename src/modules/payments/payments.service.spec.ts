import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import type { ClientSession } from 'mongoose';
import { of, throwError } from 'rxjs';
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
  EdfaPayCallbackEvent,
  edfaPayCardCallbackHash,
  EdfaPayProvider,
  edfaPayRequestHash,
} from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';

const ownerId = '507f1f77bcf86cd799439011';
const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const orderId = '90f492bb-e1b1-4689-b011-27dc0d196b15';
const providerTransactionId = '79c4f34b-781a-4a47-9c52-62ba4c99c8dc';
const amountHalalas = 1250;
const payerEmail = 'user@example.test';

// The service logs what a person should see; the tests check the records.
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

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
    addGatewayIdHint: jest.fn().mockResolvedValue(undefined),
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

/** Wallet top-up end to end, with the real EdfaPay client and handler. */
describe('PaymentsService: wallet top-up with EdfaPay Checkout', () => {
  const password = 'test-password';
  const redirectUrl = 'https://pay.edfapay.com/merchant/checkout/test-session';
  const session = { id: 'session' } as unknown as ClientSession;
  const payment = {
    _id: paymentId,
    user: ownerId,
    purpose: 'wallet_top_up',
    provider: 'edfapay',
    orderId,
    amountHalalas,
    payerEmail,
    status: PaymentStatus.INITIATING,
    redirectUrl: undefined,
  };
  /** A card callback, signed as EdfaPay signs it. */
  const cardCallback = (overrides: Record<string, string> = {}) => {
    const fields: Record<string, string> = {
      action: 'SALE',
      result: 'SUCCESS',
      status: 'SETTLED',
      order_id: orderId,
      trans_id: providerTransactionId,
      card: '512345****2346',
      amount: '12.50',
      currency: 'SAR',
      ...overrides,
    };
    return {
      ...fields,
      hash: edfaPayCardCallbackHash(
        payerEmail,
        password,
        fields.trans_id,
        fields.card,
      ),
    };
  };
  const startTopUp = (amount = amountHalalas) =>
    service.start({
      userId: ownerId,
      purpose: 'wallet_top_up',
      amountHalalas: amount,
      idempotencyKey: 'request-key',
      payerIp: '::ffff:203.0.113.7',
    });
  let http: { post: jest.Mock };
  let payments: ReturnType<typeof repositoryMock>;
  let wallet: ReturnType<typeof walletMock>;
  let service: PaymentsService;

  beforeEach(() => {
    http = {
      post: jest
        .fn()
        .mockReturnValue(of({ data: { redirect_url: redirectUrl } })),
    };
    const values: Record<string, string> = {
      EDFAPAY_CLIENT_KEY: 'test-client-key',
      EDFAPAY_PASSWORD: password,
      EDFAPAY_RETURN_URL: 'https://client.test/payment/return',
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
    wallet = walletMock(session);
    const users = {
      findById: jest.fn().mockResolvedValue({
        _id: ownerId,
        name: 'Test User',
        email: payerEmail,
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

    expect(http.post).toHaveBeenCalledTimes(1);
    const [url, form, options] = http.post.mock.calls[0] as [
      string,
      FormData,
      object,
    ];
    expect(url).toBe('https://api.edfapay.com/payment/initiate');
    expect(options).toEqual({ timeout: 15_000 });
    const sent = Object.fromEntries(form.entries());
    expect(sent).toEqual({
      action: 'SALE',
      edfa_merchant_id: 'test-client-key',
      order_id: orderId,
      order_amount: '12.50',
      order_currency: 'SAR',
      order_description: 'Ciro wallet top-up',
      req_token: 'N',
      payer_first_name: 'Test',
      payer_last_name: 'User',
      payer_email: payerEmail,
      payer_phone: '966500000000',
      payer_country: 'SA',
      payer_ip: '203.0.113.7',
      term_url_3ds: 'https://client.test/payment/return',
      auth: 'N',
      recurring_init: 'N',
      hash: edfaPayRequestHash(
        [orderId, '12.50', 'SAR', 'Ciro wallet top-up'],
        password,
      ),
    });
    expect(Object.values(sent)).not.toContain(password);
    expect(payments.create).toHaveBeenCalledTimes(1);
    expect(payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: ownerId,
        purpose: 'wallet_top_up',
        provider: 'edfapay',
        amountHalalas,
        idempotencyKey: 'request-key',
        payerEmail,
      }),
    );
    expect(result).toMatchObject({
      paymentId,
      status: PaymentStatus.PENDING,
      next: { kind: 'redirect', url: redirectUrl },
      payment: { orderId, amountHalalas, redirectUrl },
    });
  });

  it('preserves the redirect URL when a callback completes the payment before checkout returns', async () => {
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

  it('credits the wallet once for a verified card callback', async () => {
    await expect(
      service.handleEdfaPayCallback(cardCallback()),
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
      session,
    );
    expect(payments.markCompleted).toHaveBeenCalledWith(
      paymentId,
      'SETTLED',
      providerTransactionId,
      session,
    );
  });

  it('does not credit a repeated success callback twice', async () => {
    await service.handleEdfaPayCallback(cardCallback());
    payments.findByOrderId.mockResolvedValue({
      ...payment,
      status: PaymentStatus.COMPLETED,
    });

    await service.handleEdfaPayCallback(cardCallback());

    expect(wallet.transfer).toHaveBeenCalledTimes(1);
    expect(payments.markCompleted).toHaveBeenCalledTimes(1);
  });

  it('keeps the payment id of a callback with a wrong hash, without crediting', async () => {
    await expect(
      service.handleEdfaPayCallback({
        ...cardCallback(),
        hash: 'f'.repeat(32),
      }),
    ).resolves.toEqual({ status: 'queued' });

    expect(payments.addGatewayIdHint).toHaveBeenCalledWith(
      paymentId,
      providerTransactionId,
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
    expect(payments.markCompleted).not.toHaveBeenCalled();
    expect(payments.markFailed).not.toHaveBeenCalled();
  });

  it('answers 400 for a callback that names no order', async () => {
    await expect(
      service.handleEdfaPayCallback({ status: 'SETTLED' }),
    ).rejects.toThrow(new BadRequestException('Invalid EdfaPay callback'));
    expect(payments.findByOrderId).not.toHaveBeenCalled();
  });

  it('records a 3DS callback without crediting', async () => {
    await service.handleEdfaPayCallback(
      cardCallback({ result: 'REDIRECT', status: '3DS/REDIRECT' }),
    );

    expect(payments.updateIntermediate).toHaveBeenCalledWith(
      paymentId,
      '3DS/REDIRECT',
      providerTransactionId,
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('refuses a paid callback for another amount, without crediting', async () => {
    await expect(
      service.handleEdfaPayCallback(cardCallback({ amount: '12.49' })),
    ).rejects.toThrow(
      new BadRequestException('EdfaPay payment amount does not match'),
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('does not mark a checkout page outside edfapay.com as failed', async () => {
    http.post.mockReturnValueOnce(
      of({ data: { redirect_url: 'https://pay.example.test/checkout' } }),
    );

    await expect(startTopUp()).rejects.toThrow(
      'Unable to confirm EdfaPay checkout initialization',
    );

    expect(payments.markInitiationUncertain).toHaveBeenCalledWith(
      paymentId,
      'EdfaPay checkout page is not on edfapay.com; awaiting provider notification',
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
  const edfaPayPayment = { ...basePayment, provider: 'edfapay' };
  const input = {
    userId: ownerId,
    purpose: 'test_purchase',
    referenceId: 'product-1',
    amountHalalas,
    idempotencyKey: 'request-key',
  };
  const fields = { order_id: orderId };
  let calls: string[];
  let handler: {
    purpose: string;
    description: string;
    canStart: jest.Mock;
    onPaid: jest.Mock;
  };
  let provider: { name: string; prepare: jest.Mock; start: jest.Mock };
  let selector: { select: jest.Mock };
  let edfaPay: {
    name: string;
    callbackOrderId: jest.Mock;
    verifyCallback: jest.Mock;
  };
  let payments: ReturnType<typeof repositoryMock>;
  let wallet: ReturnType<typeof walletMock>;
  let service: PaymentsService;

  const paidOutcome: PaymentStartOutcome = {
    kind: 'paid',
    providerStatus: 'paid',
    providerTransactionId: `mock-${paymentId}`,
  };
  const callbackEvent = (
    overrides: Partial<EdfaPayCallbackEvent> = {},
  ): EdfaPayCallbackEvent => ({
    orderId,
    providerTransactionId,
    providerStatus: 'SETTLED',
    outcome: 'paid',
    amountHalalas,
    currency: 'SAR',
    ...overrides,
  });
  const verified = (overrides: Partial<EdfaPayCallbackEvent> = {}) => ({
    verified: true,
    event: callbackEvent(overrides),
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
      description: 'Test purchase',
      canStart: jest.fn(track('canStart', undefined)),
      onPaid: jest.fn(track('onPaid', undefined)),
    };
    provider = {
      name: 'fake',
      prepare: jest.fn(track('prepare', { data: 'prepared' })),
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
      callbackOrderId: jest.fn(() => orderId),
      verifyCallback: jest.fn(() => verified()),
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
        description: 'Test purchase',
      });
      expect(provider.start).toHaveBeenCalledWith(basePayment, 'prepared');
    });

    it('records the purpose, reference, provider and platform', async () => {
      await service.start({ ...input, platform: 'android' });

      expect(payments.create).toHaveBeenCalledWith({
        id: expect.any(String) as string,
        userId: ownerId,
        purpose: 'test_purchase',
        referenceId: 'product-1',
        amountHalalas,
        provider: 'fake',
        platform: 'android',
        idempotencyKey: 'request-key',
        orderId: expect.any(String) as string,
        payerEmail: undefined,
      });
      const [{ id, orderId: newOrderId }] = payments.create.mock.calls[0] as [
        { id: string; orderId: string },
      ];
      expect(newOrderId).not.toEqual(id);
    });

    it('saves the payer email the provider prepared', async () => {
      provider.prepare.mockResolvedValue({
        data: 'prepared',
        payerEmail: 'payer@example.test',
      });

      await service.start(input);

      expect(payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ payerEmail: 'payer@example.test' }),
      );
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

  describe('EdfaPay callback', () => {
    beforeEach(() => {
      payments.findByOrderId.mockResolvedValue(edfaPayPayment);
    });

    it('settles a verified paid callback', async () => {
      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });

      expect(edfaPay.callbackOrderId).toHaveBeenCalledWith(fields);
      expect(edfaPay.verifyCallback).toHaveBeenCalledWith(
        fields,
        edfaPayPayment,
      );
      expect(handler.onPaid).toHaveBeenCalledWith(edfaPayPayment, session);
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'SETTLED',
        providerTransactionId,
        session,
      );
    });

    it('answers 404 for an unknown order', async () => {
      payments.findByOrderId.mockResolvedValue(null);

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
        new NotFoundException('Payment order not found'),
      );
      expect(edfaPay.verifyCallback).not.toHaveBeenCalled();
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('answers 404 for a payment of another provider', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...basePayment,
        provider: 'mock',
      });

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
        new NotFoundException('Payment order not found'),
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(payments.markFailed).not.toHaveBeenCalled();
    });

    it('keeps the payment id of an unverified callback, and moves no money', async () => {
      edfaPay.verifyCallback.mockReturnValue({
        verified: false,
        gatewayPaymentId: 'gateway-id-1',
      });

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'queued',
      });
      expect(payments.addGatewayIdHint).toHaveBeenCalledWith(
        paymentId,
        'gateway-id-1',
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.updateIntermediate).not.toHaveBeenCalled();
    });

    it('answers 400 for an unverified callback that names no payment id', async () => {
      edfaPay.verifyCallback.mockReturnValue({ verified: false });

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
        new BadRequestException(
          'EdfaPay callback could not be verified and names no payment id',
        ),
      );
      expect(payments.addGatewayIdHint).not.toHaveBeenCalled();
    });

    it('refuses another currency', async () => {
      edfaPay.verifyCallback.mockReturnValue(verified({ currency: 'USD' }));

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
        new BadRequestException('EdfaPay payment currency does not match'),
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('refuses an amount it could not read', async () => {
      edfaPay.verifyCallback.mockReturnValue(verified({ amountHalalas: null }));

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
        new BadRequestException('EdfaPay payment amount does not match'),
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('marks a declined payment failed, without the handler', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'failed', providerStatus: 'DECLINED' }),
      );

      await service.handleEdfaPayCallback(fields);

      expect(payments.markFailed).toHaveBeenCalledWith(
        paymentId,
        'DECLINED',
        providerTransactionId,
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('records a 3DS callback', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'pending', providerStatus: '3DS/REDIRECT' }),
      );

      await service.handleEdfaPayCallback(fields);

      expect(payments.updateIntermediate).toHaveBeenCalledWith(
        paymentId,
        '3DS/REDIRECT',
        providerTransactionId,
      );
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('logs a refund, and changes nothing', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'refund', providerStatus: 'REFUND' }),
      );

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });
      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.markCompleted).not.toHaveBeenCalled();
      expect(payments.updateIntermediate).not.toHaveBeenCalled();
    });

    it('keeps the payment id of a status it does not know', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'unsupported', providerStatus: 'ODD' }),
      );

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'queued',
      });
      expect(payments.addGatewayIdHint).toHaveBeenCalledWith(
        paymentId,
        providerTransactionId,
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
    });

    it('answers 409 when a success arrives for a failed payment', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        status: PaymentStatus.FAILED,
      });

      await expect(service.handleEdfaPayCallback(fields)).rejects.toThrow(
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
