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
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import { of, throwError } from 'rxjs';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { WalletTopUpHandler } from '../ciro-fuel/ciro-fuel-payment/wallet-top-up.handler';
import type { UsersRepository } from '../users/users.repository';
import { UsersService } from '../users/users.service';
import { AccountFrozenError } from '../wallet/ledger.errors';
import { EntryType } from '../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import {
  PaymentProviderSelector,
  PaymentStartOutcome,
  PaymentStatusCheck,
} from './payment-provider';
import { DEFAULT_PAYMENTS_CONFIG } from './payments.config';
import { PaymentsRepository, ReviewChange } from './payments.repository';
import {
  appStatusOf,
  paymentAlertDetails,
  PaymentsService,
} from './payments.service';
import {
  EdfaPayCallbackEvent,
  edfaPayCardCallbackHash,
  EdfaPayProvider,
  edfaPayRequestHash,
} from './providers/edfapay.provider';
import { MockPaymentProvider } from './providers/mock.provider';
import type { PaymentDocument } from './schemas/payment.schema';

const ownerId = '507f1f77bcf86cd799439011';
const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const orderId = '90f492bb-e1b1-4689-b011-27dc0d196b15';
const providerTransactionId = '79c4f34b-781a-4a47-9c52-62ba4c99c8dc';
const amountHalalas = 1250;
const payerEmail = 'user@example.test';
const OPEN = [PaymentStatus.INITIATING, PaymentStatus.PENDING];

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
    recordCreditFailure: jest
      .fn()
      .mockResolvedValue({ ...payment, creditAttempts: 1 }),
    markNeedsReview: jest.fn(
      (
        _id: string,
        _from: PaymentStatus[],
        change: ReviewChange,
      ): Promise<object | null> =>
        Promise.resolve({
          ...payment,
          status: PaymentStatus.NEEDS_REVIEW,
          reviewReason: change.reason,
        }),
    ),
    addGatewayIdHint: jest.fn().mockResolvedValue(undefined),
    markStorePending: jest.fn().mockResolvedValue(null),
    findByIdempotencyKey: jest.fn().mockResolvedValue(null),
  };
}

function walletMock(session: ClientSession) {
  return {
    findUserWallet: jest
      .fn()
      .mockResolvedValue({ _id: 'owner-wallet', frozen: false }),
    getSystemAccount: jest.fn((code: string) =>
      Promise.resolve(`${code}-account`),
    ),
    getOrCreateUserWallet: jest.fn().mockResolvedValue({ _id: 'owner-wallet' }),
    runInTransaction: jest.fn(
      (fn: (session: ClientSession) => Promise<unknown>) => fn(session),
    ),
    transfer: jest.fn().mockResolvedValue({}),
  };
}

function alertsMock() {
  return { alert: jest.fn().mockResolvedValue(undefined) };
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
  let alerts: ReturnType<typeof alertsMock>;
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
    alerts = alertsMock();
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
      alerts as unknown as OpsAlertService,
      DEFAULT_PAYMENTS_CONFIG,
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

  it('refuses a top-up to a frozen wallet before EdfaPay is called', async () => {
    wallet.findUserWallet.mockResolvedValue({
      _id: 'owner-wallet',
      frozen: true,
    });

    const error = await startTopUp().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      message: 'This wallet is frozen while the account is a linked child',
      error: 'ACCOUNT_FROZEN',
    });
    expect(http.post).not.toHaveBeenCalled();
    expect(payments.create).not.toHaveBeenCalled();
  });

  it('credits the wallet once for a verified card callback, from gateway_clearing', async () => {
    await expect(
      service.handleEdfaPayCallback(cardCallback()),
    ).resolves.toEqual({ status: 'processed' });

    expect(wallet.getSystemAccount).toHaveBeenCalledTimes(1);
    expect(wallet.getSystemAccount).toHaveBeenCalledWith('gateway_clearing');
    expect(wallet.transfer).toHaveBeenCalledWith(
      {
        type: EntryType.TOP_UP,
        fromAccountId: 'gateway_clearing-account',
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

  it('keeps a callback with a wrong hash as a hint, without crediting', async () => {
    await expect(
      service.handleEdfaPayCallback({
        ...cardCallback(),
        hash: 'f'.repeat(32),
      }),
    ).resolves.toEqual({ status: 'queued' });

    expect(payments.addGatewayIdHint).toHaveBeenCalledWith(
      paymentId,
      providerTransactionId,
      expect.any(Date),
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

  it('sends a callback for another amount to review, without crediting', async () => {
    await service.handleEdfaPayCallback(cardCallback({ amount: '12.49' }));

    expect(payments.markNeedsReview).toHaveBeenCalledWith(
      paymentId,
      [...OPEN, PaymentStatus.FAILED],
      expect.objectContaining({
        reason: 'conflicting_status',
        paidAt: expect.any(Date) as Date,
      }),
    );
    expect(alerts.alert).toHaveBeenCalledWith(
      'PAYMENT_NEEDS_REVIEW',
      expect.stringContaining('1249 halalas'),
      expect.objectContaining({ paymentId, reason: 'conflicting_status' }),
    );
    expect(wallet.transfer).not.toHaveBeenCalled();
  });

  it('sends a paid top-up to a frozen wallet to review at once', async () => {
    wallet.transfer.mockRejectedValue(
      new AccountFrozenError(new Types.ObjectId()),
    );

    await expect(
      service.handleEdfaPayCallback(cardCallback()),
    ).resolves.toEqual({ status: 'processed' });

    expect(payments.markCompleted).not.toHaveBeenCalled();
    expect(payments.recordCreditFailure).toHaveBeenCalledWith(paymentId, {
      error:
        'ACCOUNT_FROZEN: This wallet is frozen while the account is a linked child',
      providerStatus: 'SETTLED',
      providerTransactionId,
      at: expect.any(Date) as Date,
    });
    expect(payments.markNeedsReview).toHaveBeenCalledWith(
      paymentId,
      OPEN,
      expect.objectContaining({ reason: 'handler_failed' }),
    );
    expect(alerts.alert).toHaveBeenCalledTimes(1);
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
  let selector: { select: jest.Mock; ledgerAccountOf: jest.Mock };
  let edfaPay: {
    name: string;
    callbackOrderId: jest.Mock;
    verifyCallback: jest.Mock;
  };
  let payments: ReturnType<typeof repositoryMock>;
  let wallet: ReturnType<typeof walletMock>;
  let alerts: ReturnType<typeof alertsMock>;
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
  const asPayment = (value: object) => value as unknown as PaymentDocument;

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
      ledgerAccountOf: jest.fn((payment: { provider: string }) => {
        const accounts: Record<string, string> = {
          edfapay: 'gateway_clearing',
          fake: 'simulation_funding',
        };
        const account = accounts[payment.provider];
        if (!account) {
          throw new PaymentHandlerRefusal(
            'UNKNOWN_PROVIDER',
            `This server has no payment provider "${payment.provider}"`,
          );
        }
        return account;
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
    alerts = alertsMock();

    const registry = new PaymentHandlerRegistry();
    registry.register(handler as PaymentHandler);
    service = new PaymentsService(
      payments as unknown as PaymentsRepository,
      registry,
      selector as unknown as PaymentProviderSelector,
      edfaPay as unknown as EdfaPayProvider,
      wallet as unknown as WalletService,
      alerts as unknown as OpsAlertService,
      DEFAULT_PAYMENTS_CONFIG,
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
      expect(handler.onPaid).toHaveBeenCalledWith(
        basePayment,
        session,
        'simulation_funding-account',
      );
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

    it.each([PaymentStatus.NEEDS_REVIEW, PaymentStatus.REFUNDED])(
      'leaves a %s payment to the person resolving it',
      async (status) => {
        payments.findByOrderId.mockResolvedValue({ ...basePayment, status });

        await expect(service.start(input)).resolves.toMatchObject({ status });
        expect(handler.onPaid).not.toHaveBeenCalled();
        expect(payments.markNeedsReview).not.toHaveBeenCalled();
      },
    );

    it('looks again when the payment changed during settlement', async () => {
      payments.markCompleted.mockResolvedValueOnce(null).mockResolvedValueOnce({
        ...basePayment,
        status: PaymentStatus.COMPLETED,
      });

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.COMPLETED,
      });
      expect(wallet.runInTransaction).toHaveBeenCalledTimes(2);
      expect(payments.recordCreditFailure).not.toHaveBeenCalled();
    });

    it('stops looking again after three changes and keeps the payment for the recovery job', async () => {
      payments.markCompleted.mockResolvedValue(null);

      await expect(service.start(input)).rejects.toThrow(
        new ConflictException('Payment state changed during settlement'),
      );
      expect(handler.onPaid).toHaveBeenCalledTimes(3);
      expect(payments.recordCreditFailure).toHaveBeenCalledTimes(1);
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
    });

    it('keeps a paid payment open for the recovery job when crediting fails', async () => {
      handler.onPaid.mockRejectedValue(new Error('ledger down'));

      await expect(service.start(input)).rejects.toThrow('ledger down');

      expect(payments.markCompleted).not.toHaveBeenCalled();
      expect(payments.recordCreditFailure).toHaveBeenCalledWith(paymentId, {
        error: 'Error: ledger down',
        providerStatus: 'paid',
        providerTransactionId: `mock-${paymentId}`,
        at: expect.any(Date) as Date,
      });
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
      expect(alerts.alert).not.toHaveBeenCalled();
    });

    it('sends the payment to review after the last allowed attempt', async () => {
      handler.onPaid.mockRejectedValue(new Error('ledger down'));
      payments.recordCreditFailure.mockResolvedValue({
        ...basePayment,
        creditAttempts: DEFAULT_PAYMENTS_CONFIG.maxCreditAttempts,
      });

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.NEEDS_REVIEW,
      });
      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        OPEN,
        expect.objectContaining({
          reason: 'handler_failed',
          note: expect.stringContaining('crediting failed 5 times') as string,
        }),
      );
      expect(alerts.alert).toHaveBeenCalledTimes(1);
      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_NEEDS_REVIEW',
        expect.any(String),
        expect.objectContaining({ paymentId, reason: 'handler_failed' }),
      );
    });

    it('sends the payment to review at once when the handler refuses', async () => {
      handler.onPaid.mockRejectedValue(
        new PaymentHandlerRefusal('ACCOUNT_FROZEN', 'frozen'),
      );

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.NEEDS_REVIEW,
      });
      expect(payments.recordCreditFailure).toHaveBeenCalledWith(
        paymentId,
        expect.objectContaining({ error: 'ACCOUNT_FROZEN: frozen' }),
      );
      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        OPEN,
        expect.objectContaining({
          reason: 'handler_failed',
          note: expect.stringContaining(
            'its handler refused it: ACCOUNT_FROZEN: frozen',
          ) as string,
        }),
      );
    });

    describe('of a user who deleted their account', () => {
      const settle = async (payment: object) => {
        payments.findByOrderId.mockResolvedValue(payment);
        const registry = new PaymentHandlerRegistry();
        registry.register(handler as PaymentHandler);
        const users = { isDeleted: jest.fn().mockResolvedValue(true) };
        const withUsers = new PaymentsService(
          payments as unknown as PaymentsRepository,
          registry,
          {
            ...selector,
            ledgerAccountOf: jest.fn().mockReturnValue('gateway_clearing'),
          } as unknown as PaymentProviderSelector,
          edfaPay as unknown as EdfaPayProvider,
          wallet as unknown as WalletService,
          alerts as unknown as OpsAlertService,
          DEFAULT_PAYMENTS_CONFIG,
          users as unknown as UsersRepository,
        );
        const settled = await withUsers.retrySettlement(asPayment(payment));
        expect(users.isDeleted).toHaveBeenCalledWith(ownerId, session);
        return settled;
      };

      it.each([
        ['edfapay', "Refund it in full in the provider's dashboard"],
        ['apple', 'Only Apple can refund this purchase'],
      ])(
        'sends an %s payment to review with how to refund it, and credits nothing',
        async (name, advice) => {
          await expect(
            settle({ ...basePayment, provider: name }),
          ).resolves.toMatchObject({ status: PaymentStatus.NEEDS_REVIEW });

          expect(handler.onPaid).not.toHaveBeenCalled();
          expect(payments.markCompleted).not.toHaveBeenCalled();
          expect(payments.markNeedsReview).toHaveBeenCalledWith(
            paymentId,
            OPEN,
            expect.objectContaining({
              reason: 'handler_failed',
              note: expect.stringContaining(advice) as string,
            }),
          );
        },
      );
    });

    it('credits from the ledger account of the payment’s provider, found before the transaction', async () => {
      await service.start(input);

      expect(selector.ledgerAccountOf).toHaveBeenCalledWith(basePayment);
      expect(wallet.getSystemAccount).toHaveBeenCalledWith(
        'simulation_funding',
      );
      // A system account made inside a transaction would be invisible to it.
      expect(wallet.getSystemAccount.mock.invocationCallOrder[0]).toBeLessThan(
        wallet.runInTransaction.mock.invocationCallOrder[0],
      );
      expect(handler.onPaid).toHaveBeenCalledWith(
        basePayment,
        session,
        'simulation_funding-account',
      );
    });

    it('sends a payment whose provider this server does not have to review, moving no money', async () => {
      const retired = { ...basePayment, provider: 'retired' };
      payments.findByOrderId.mockResolvedValue(retired);

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.NEEDS_REVIEW,
      });
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
      expect(handler.onPaid).not.toHaveBeenCalled();
      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        OPEN,
        expect.objectContaining({
          reason: 'handler_failed',
          note: expect.stringContaining(
            'UNKNOWN_PROVIDER: This server has no payment provider "retired"',
          ) as string,
        }),
      );
    });

    it('answers with the closed payment when another request closed it meanwhile', async () => {
      handler.onPaid.mockRejectedValue(new Error('write conflict'));
      payments.recordCreditFailure.mockResolvedValue(null);
      payments.findByOrderId
        .mockResolvedValueOnce(basePayment)
        .mockResolvedValueOnce(basePayment)
        .mockResolvedValueOnce({
          ...basePayment,
          status: PaymentStatus.COMPLETED,
        });

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.COMPLETED,
      });
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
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
      expect(handler.onPaid).toHaveBeenCalledWith(
        edfaPayPayment,
        session,
        'gateway_clearing-account',
      );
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

    it('keeps the payment id of an unverified callback as a hint, and moves no money', async () => {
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
        expect.any(Date),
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

    it('sends another currency to review, without crediting', async () => {
      edfaPay.verifyCallback.mockReturnValue(verified({ currency: 'USD' }));

      await service.handleEdfaPayCallback(fields);

      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        [...OPEN, PaymentStatus.FAILED],
        expect.objectContaining({
          reason: 'conflicting_status',
          providerStatus: 'SETTLED',
          providerTransactionId,
          paidAt: expect.any(Date) as Date,
          note: expect.stringContaining('1250 halalas in USD') as string,
        }),
      );
      expect(alerts.alert).toHaveBeenCalledTimes(1);
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });

    it('sends an amount it could not read to review, without crediting', async () => {
      edfaPay.verifyCallback.mockReturnValue(verified({ amountHalalas: null }));

      await service.handleEdfaPayCallback(fields);

      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        [...OPEN, PaymentStatus.FAILED],
        expect.objectContaining({
          reason: 'conflicting_status',
          note: expect.stringContaining('an unreadable amount') as string,
        }),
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

    it('reads the payment again when it changed before it could fail', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'failed', providerStatus: 'DECLINED' }),
      );
      payments.markFailed.mockResolvedValueOnce(null);
      payments.findByOrderId
        .mockResolvedValueOnce(edfaPayPayment)
        .mockResolvedValueOnce({
          ...edfaPayPayment,
          status: PaymentStatus.FAILED,
        });

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });
      expect(payments.markFailed).toHaveBeenCalledTimes(1);
      expect(alerts.alert).not.toHaveBeenCalled();
    });

    it('sends a decline to review when the money was already reported', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'failed', providerStatus: 'DECLINED' }),
      );
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        paidAt: new Date(),
      });

      await service.handleEdfaPayCallback(fields);

      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        OPEN,
        expect.objectContaining({ reason: 'conflicting_status' }),
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
    });

    it('raises an alert when a completed payment is reported failed, and changes nothing', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'failed', providerStatus: 'DECLINED' }),
      );
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        status: PaymentStatus.COMPLETED,
      });

      await service.handleEdfaPayCallback(fields);

      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_FAILED_AFTER_COMPLETION',
        expect.any(String),
        expect.objectContaining({ paymentId, providerStatus: 'DECLINED' }),
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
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

    it('raises a refund notice for ops, and changes nothing', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'refund', providerStatus: 'REFUND' }),
      );

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });
      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_REFUND_NOTICE',
        expect.any(String),
        expect.objectContaining({ paymentId, providerStatus: 'REFUND' }),
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.markCompleted).not.toHaveBeenCalled();
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
    });

    it('keeps a status it does not know as a hint', async () => {
      edfaPay.verifyCallback.mockReturnValue(
        verified({ outcome: 'unsupported', providerStatus: 'ODD' }),
      );

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'queued',
      });
      expect(payments.addGatewayIdHint).toHaveBeenCalledWith(
        paymentId,
        providerTransactionId,
        expect.any(Date),
      );
      expect(payments.markFailed).not.toHaveBeenCalled();
    });

    it('sends a paid callback for a failed payment to review, with one alert even on a repeat', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        status: PaymentStatus.FAILED,
      });
      payments.markNeedsReview
        .mockResolvedValueOnce({
          ...edfaPayPayment,
          status: PaymentStatus.NEEDS_REVIEW,
        })
        .mockResolvedValueOnce(null);

      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });
      await expect(service.handleEdfaPayCallback(fields)).resolves.toEqual({
        status: 'processed',
      });

      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        [PaymentStatus.FAILED],
        expect.objectContaining({
          reason: 'paid_after_failure',
          providerStatus: 'SETTLED',
          providerTransactionId,
          paidAt: expect.any(Date) as Date,
        }),
      );
      expect(alerts.alert).toHaveBeenCalledTimes(1);
      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_NEEDS_REVIEW',
        expect.any(String),
        expect.objectContaining({ paymentId, reason: 'paid_after_failure' }),
      );
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('sends a paid callback for a retired purpose to review', async () => {
      payments.findByOrderId.mockResolvedValue({
        ...edfaPayPayment,
        purpose: 'retired_purpose',
      });

      await service.handleEdfaPayCallback(fields);

      expect(payments.recordCreditFailure).toHaveBeenCalledWith(
        paymentId,
        expect.objectContaining({
          error:
            'NO_HANDLER: No payment handler is registered for "retired_purpose"',
        }),
      );
      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        OPEN,
        expect.objectContaining({ reason: 'handler_failed' }),
      );
    });
  });

  describe('applyStatusCheck', () => {
    const paid: PaymentStatusCheck = {
      outcome: 'paid',
      providerStatus: 'settled',
      providerTransactionId,
      amountHalalas,
      currency: 'SAR',
    };

    it('settles a paid answer', async () => {
      await service.applyStatusCheck(asPayment(basePayment), paid);

      expect(handler.onPaid).toHaveBeenCalledWith(
        basePayment,
        session,
        'simulation_funding-account',
      );
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'settled',
        providerTransactionId,
        session,
      );
    });

    it('sends a paid answer for another amount to review', async () => {
      await service.applyStatusCheck(asPayment(basePayment), {
        ...paid,
        amountHalalas: 999,
      });

      expect(payments.markNeedsReview).toHaveBeenCalledWith(
        paymentId,
        [...OPEN, PaymentStatus.FAILED],
        expect.objectContaining({ reason: 'conflicting_status' }),
      );
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('fails a declined answer', async () => {
      await service.applyStatusCheck(asPayment(basePayment), {
        outcome: 'failed',
        providerStatus: 'declined',
        providerTransactionId,
      });

      expect(payments.markFailed).toHaveBeenCalledWith(
        paymentId,
        'declined',
        providerTransactionId,
      );
    });

    it('records a pending answer', async () => {
      await service.applyStatusCheck(asPayment(basePayment), {
        outcome: 'pending',
        providerStatus: 'pending',
        providerTransactionId,
      });

      expect(payments.updateIntermediate).toHaveBeenCalledWith(
        paymentId,
        'pending',
        providerTransactionId,
      );
    });

    it.each<PaymentStatusCheck>([
      { outcome: 'not_found' },
      { outcome: 'unknown', reason: 'no answer' },
    ])('changes nothing for $outcome', async (result) => {
      await service.applyStatusCheck(asPayment(basePayment), result);

      expect(payments.markFailed).not.toHaveBeenCalled();
      expect(payments.updateIntermediate).not.toHaveBeenCalled();
      expect(payments.markNeedsReview).not.toHaveBeenCalled();
      expect(wallet.runInTransaction).not.toHaveBeenCalled();
    });
  });

  describe('retrySettlement', () => {
    it('credits a payment again with what the provider reported', async () => {
      const reported = {
        ...basePayment,
        status: PaymentStatus.PENDING,
        providerStatus: 'SETTLED',
        providerTransactionId,
        paidAt: new Date(),
      };
      payments.findByOrderId.mockResolvedValue(reported);

      await expect(
        service.retrySettlement(asPayment(reported)),
      ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
      expect(handler.onPaid).toHaveBeenCalledWith(
        reported,
        session,
        'simulation_funding-account',
      );
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'SETTLED',
        providerTransactionId,
        session,
      );
    });

    it('credits a store payment with no amount check', async () => {
      const reported = {
        ...basePayment,
        amountHalalas: 999,
        status: PaymentStatus.PENDING,
        providerStatus: 'ONE_TIME_CHARGE',
        providerTransactionId: '2000000123',
        paidAt: new Date(),
      };
      payments.findByOrderId.mockResolvedValue(reported);

      await expect(
        service.retrySettlement(asPayment(reported)),
      ).resolves.toMatchObject({ status: PaymentStatus.COMPLETED });
      expect(payments.markCompleted).toHaveBeenCalledWith(
        paymentId,
        'ONE_TIME_CHARGE',
        '2000000123',
        session,
      );
    });
  });

  describe('a store payment', () => {
    const store = { productId: 'minutes.60', accountToken: 'token-1' };
    const storePending = {
      ...basePayment,
      provider: 'apple',
      status: PaymentStatus.PENDING,
      storeProductId: 'minutes.60',
      storeAccountToken: 'token-1',
    };

    beforeEach(() => {
      provider.prepare.mockResolvedValue({ data: 'prepared', store });
      provider.start.mockResolvedValue({ kind: 'store' });
    });

    it('saves the product and the token, and tells the app to buy it', async () => {
      payments.markStorePending.mockResolvedValue(storePending);

      await expect(service.start(input)).resolves.toEqual({
        paymentId,
        status: PaymentStatus.PENDING,
        next: {
          kind: 'store',
          storeProductId: 'minutes.60',
          accountToken: 'token-1',
        },
        payment: storePending,
      });
      expect(payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          storeProductId: 'minutes.60',
          storeAccountToken: 'token-1',
        }),
      );
      expect(payments.markStorePending).toHaveBeenCalledWith(paymentId);
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('answers with the payment as it is when the store got there first', async () => {
      const completed = {
        ...storePending,
        status: PaymentStatus.COMPLETED,
        providerTransactionId: '2000000123',
      };
      payments.findForUser.mockResolvedValue(completed);

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.COMPLETED,
        next: { kind: 'none' },
      });
      expect(payments.findForUser).toHaveBeenCalledWith(paymentId, ownerId);
    });

    it('answers 404 when the payment is gone', async () => {
      payments.findForUser.mockResolvedValue(null);

      await expect(service.start(input)).rejects.toThrow(NotFoundException);
    });

    it('stops showing the product once its transaction is saved', async () => {
      payments.markStorePending.mockResolvedValue({
        ...storePending,
        providerTransactionId: '2000000123',
      });

      await expect(service.start(input)).resolves.toMatchObject({
        status: PaymentStatus.PENDING,
        next: { kind: 'none' },
      });
    });
  });

  describe('resume', () => {
    it('answers null when the key started no payment', async () => {
      await expect(service.resume(ownerId, 'request-key')).resolves.toBeNull();
      expect(payments.findByIdempotencyKey).toHaveBeenCalledWith(
        ownerId,
        'request-key',
      );
    });

    it.each([
      [
        'an open page',
        { status: PaymentStatus.PENDING, redirectUrl: 'https://pay.test/1' },
        { kind: 'redirect', url: 'https://pay.test/1' },
      ],
      [
        'an open store purchase',
        {
          status: PaymentStatus.PENDING,
          storeProductId: 'minutes.60',
          storeAccountToken: 'token-1',
        },
        {
          kind: 'store',
          storeProductId: 'minutes.60',
          accountToken: 'token-1',
        },
      ],
      [
        'a completed payment',
        { status: PaymentStatus.COMPLETED, redirectUrl: 'https://pay.test/1' },
        { kind: 'none' },
      ],
      ['a failed payment', { status: PaymentStatus.FAILED }, { kind: 'none' }],
    ])('answers %s as start answered it', async (_why, fields, next) => {
      const earlier = { ...basePayment, ...fields };
      payments.findByIdempotencyKey.mockResolvedValue(earlier);

      await expect(service.resume(ownerId, 'request-key')).resolves.toEqual({
        paymentId,
        status: fields.status,
        next,
        payment: earlier,
      });
      expect(provider.start).not.toHaveBeenCalled();
    });

    it('answers 409 while the first request is still starting', async () => {
      payments.findByIdempotencyKey.mockResolvedValue(basePayment);

      await expect(service.resume(ownerId, 'request-key')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('appStatusOf', () => {
    it.each([
      [PaymentStatus.INITIATING, 'pending'],
      [PaymentStatus.PENDING, 'pending'],
      [PaymentStatus.NEEDS_REVIEW, 'pending'],
      [PaymentStatus.COMPLETED, 'completed'],
      [PaymentStatus.FAILED, 'failed'],
      [PaymentStatus.REFUNDED, 'failed'],
    ])('shows a %s payment as %s', (status, shown) => {
      expect(appStatusOf(status)).toBe(shown);
    });
  });

  describe('paymentAlertDetails', () => {
    it('names the payment, without the payer’s email', () => {
      expect(
        paymentAlertDetails(asPayment({ ...basePayment, payerEmail }), {
          reason: 'handler_failed',
        }),
      ).toEqual({
        paymentId,
        orderId,
        purpose: 'test_purchase',
        provider: 'fake',
        amountHalalas,
        status: PaymentStatus.INITIATING,
        reason: 'handler_failed',
      });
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
