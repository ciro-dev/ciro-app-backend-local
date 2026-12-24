import {
  BadRequestException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { UsersService } from '../../users/users.service';
import type { PaymentDocument } from '../schemas/payment.schema';
import {
  EdfaPayCheckout,
  EdfaPayProvider,
  edfaPayWebhookSignature,
} from './edfapay.provider';

describe('EdfaPayProvider', () => {
  const secret = 'test-webhook-secret';
  const checkout: EdfaPayCheckout = {
    gateway: {
      apiKey: 'test-api-key',
      baseUrl: 'https://app-api.edfapay.com/api/v1',
      successUrl: 'https://client.test/payment/success',
      failureUrl: 'https://client.test/payment/failure',
    },
    customer: {
      name: 'Test User',
      email: 'user@example.test',
      phone: '+966500000000',
    },
  };
  const payment = {
    _id: 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c',
    orderId: '90f492bb-e1b1-4689-b011-27dc0d196b15',
    amountHalalas: 1250,
  } as unknown as PaymentDocument;
  const input = {
    userId: '507f1f77bcf86cd799439011',
    purpose: 'wallet_top_up',
    amountHalalas: 1250,
    idempotencyKey: 'request-key',
  };
  let values: Record<string, string>;
  let http: { post: jest.Mock };
  let users: { findById: jest.Mock };
  let provider: EdfaPayProvider;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    values = {
      EDFAPAY_API_KEY: 'test-api-key',
      EDFAPAY_API_BASE_URL: 'https://app-api.edfapay.com/api/v1/',
      EDFAPAY_SUCCESS_URL: 'https://client.test/payment/success',
      EDFAPAY_FAILURE_URL: 'https://client.test/payment/failure',
      EDFAPAY_WEBHOOK_SECRET: secret,
    };
    const config = {
      get: jest.fn(
        (key: string, fallback?: unknown) => values[key] ?? fallback,
      ),
    };
    http = {
      post: jest.fn().mockReturnValue(
        of({
          data: {
            code: 200,
            data: { redirectUrl: 'https://app.edfapay.com/pay/checkout?s=1' },
          },
        }),
      ),
    };
    users = {
      findById: jest.fn().mockResolvedValue({
        name: 'Test User',
        email: 'user@example.test',
        phoneNumber: '+966500000000',
      }),
    };
    provider = new EdfaPayProvider(
      http as unknown as HttpService,
      config as unknown as ConfigService,
      users as unknown as UsersService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('prepare', () => {
    it('returns the gateway settings and the customer', async () => {
      await expect(provider.prepare(input)).resolves.toEqual(checkout);
      expect(users.findById).toHaveBeenCalledWith(input.userId);
    });

    it.each(['EDFAPAY_API_KEY', 'EDFAPAY_SUCCESS_URL', 'EDFAPAY_FAILURE_URL'])(
      'answers 503 without %s, before looking up the user',
      async (key) => {
        delete values[key];

        await expect(provider.prepare(input)).rejects.toThrow(
          new ServiceUnavailableException('EdfaPay checkout is not configured'),
        );
        expect(users.findById).not.toHaveBeenCalled();
      },
    );

    it('uses the default API address when none is set', async () => {
      delete values.EDFAPAY_API_BASE_URL;

      await expect(provider.prepare(input)).resolves.toMatchObject({
        gateway: { baseUrl: 'https://app-api.edfapay.com/api/v1' },
      });
    });

    it('answers 404 for an unknown user', async () => {
      users.findById.mockResolvedValue(null);

      await expect(provider.prepare(input)).rejects.toThrow(
        new NotFoundException('User not found'),
      );
    });

    it('prefers the email given for this payment', async () => {
      await expect(
        provider.prepare({ ...input, email: 'other@example.test' }),
      ).resolves.toMatchObject({
        customer: { email: 'other@example.test' },
      });
    });

    it('answers 400 without any email', async () => {
      users.findById.mockResolvedValue({
        name: 'Test User',
        phoneNumber: '+966500000000',
      });

      await expect(provider.prepare(input)).rejects.toThrow(
        new BadRequestException(
          'An email address is required to start an EdfaPay checkout',
        ),
      );
    });

    it.each([
      ['name', { name: '  ' }],
      ['phone number', { phoneNumber: '' }],
    ])('answers 400 without a %s', async (_label, change) => {
      users.findById.mockResolvedValue({
        name: 'Test User',
        email: 'user@example.test',
        phoneNumber: '+966500000000',
        ...change,
      });

      await expect(provider.prepare(input)).rejects.toThrow(
        new BadRequestException(
          'A name and phone number are required to start an EdfaPay checkout',
        ),
      );
    });
  });

  describe('start', () => {
    it('asks EdfaPay for a checkout page and returns it', async () => {
      await expect(provider.start(payment, checkout)).resolves.toEqual({
        kind: 'redirect',
        url: 'https://app.edfapay.com/pay/checkout?s=1',
      });
      expect(http.post).toHaveBeenCalledWith(
        'https://app-api.edfapay.com/api/v1/payment-gateway/initiate',
        {
          orderId: payment.orderId,
          currency: 'SAR',
          amount: '12.50',
          customerDetails: checkout.customer,
          auth: 'N',
          successUrl: checkout.gateway.successUrl,
          failureUrl: checkout.gateway.failureUrl,
        },
        { headers: { 'X-API-KEY': 'test-api-key' }, timeout: 15_000 },
      );
    });

    it.each([
      'https://edfapay.com/pay',
      'https://pay.edfapay.com/checkout?s=1',
    ])('accepts the EdfaPay page %s', async (url) => {
      http.post.mockReturnValue(
        of({ data: { code: 200, data: { redirectUrl: url } } }),
      );

      await expect(provider.start(payment, checkout)).resolves.toEqual({
        kind: 'redirect',
        url,
      });
    });

    it.each([
      'http://app.edfapay.com/pay',
      'https://edfapay.com.evil.test/pay',
      'https://notedfapay.com/pay',
      'https://evil.test/app.edfapay.com',
      'not a url',
    ])('does not trust the page %s', async (url) => {
      http.post.mockReturnValue(
        of({ data: { code: 200, data: { redirectUrl: url } } }),
      );

      await expect(provider.start(payment, checkout)).resolves.toEqual({
        kind: 'unknown',
        reason:
          'EdfaPay checkout response was invalid; awaiting provider notification',
        message: 'Unable to confirm EdfaPay checkout initialization',
      });
    });

    it('treats a refusal in the response as definite', async () => {
      http.post.mockReturnValue(of({ data: { code: 400 } }));

      await expect(provider.start(payment, checkout)).resolves.toEqual({
        kind: 'rejected',
        reason: 'EdfaPay rejected checkout initialization',
        message: 'Unable to confirm EdfaPay checkout initialization',
      });
    });

    it.each([400, 401, 403, 404, 422])(
      'treats HTTP %i as a definite refusal',
      async (status) => {
        http.post.mockReturnValue(
          throwError(() =>
            Object.assign(new Error(`status ${status}`), {
              isAxiosError: true,
              response: { status },
            }),
          ),
        );

        await expect(provider.start(payment, checkout)).resolves.toEqual({
          kind: 'rejected',
          reason: `EdfaPay rejected checkout initialization with HTTP ${status}`,
          message: 'EdfaPay rejected checkout initialization',
        });
      },
    );

    it.each([
      ['HTTP 408', { isAxiosError: true, response: { status: 408 } }],
      ['HTTP 409', { isAxiosError: true, response: { status: 409 } }],
      ['HTTP 500', { isAxiosError: true, response: { status: 500 } }],
      ['a timeout', { isAxiosError: true, code: 'ECONNABORTED' }],
      ['an unexpected error', {}],
    ])('treats %s as an unknown outcome', async (_label, fields) => {
      http.post.mockReturnValue(
        throwError(() => Object.assign(new Error('failed'), fields)),
      );

      await expect(provider.start(payment, checkout)).resolves.toEqual({
        kind: 'unknown',
        reason:
          'EdfaPay checkout response was not received; awaiting provider notification',
        message:
          'EdfaPay checkout outcome is unknown; check the payment status',
      });
    });
  });

  describe('parseWebhook', () => {
    const event = {
      orderId: '90f492bb-e1b1-4689-b011-27dc0d196b15',
      transactionId: '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
      amount: '12.50',
      currencyCode: 682,
      status: 'Approved',
      type: 'Purchase',
    };
    const signed = (body: unknown) => {
      const rawBody = Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
      );
      return [rawBody, edfaPayWebhookSignature(rawBody, secret)] as const;
    };

    it('returns the checked notification', () => {
      expect(provider.parseWebhook(...signed(event))).toEqual({
        orderId: event.orderId,
        providerTransactionId: event.transactionId,
        providerStatus: 'Approved',
        amountHalalas: 1250,
        currency: 'SAR',
        outcome: 'paid',
      });
    });

    it('answers 503 without a webhook secret', () => {
      const [rawBody, signature] = signed(event);
      delete values.EDFAPAY_WEBHOOK_SECRET;

      expect(() => provider.parseWebhook(rawBody, signature)).toThrow(
        new ServiceUnavailableException(
          'EdfaPay webhook verification is not configured',
        ),
      );
    });

    it.each([
      ['no signature', undefined],
      ['a signature that is not hex', 'z'.repeat(64)],
      ['a short signature', 'ab'],
      ['another signature', '0'.repeat(64)],
    ])('answers 401 for %s', (_label, signature) => {
      const [rawBody] = signed(event);

      expect(() => provider.parseWebhook(rawBody, signature)).toThrow(
        new UnauthorizedException('Invalid EdfaPay webhook signature'),
      );
    });

    it('answers 401 when the signed body was changed', () => {
      const [, signature] = signed(event);
      const changed = Buffer.from(JSON.stringify({ ...event, amount: '99' }));

      expect(() => provider.parseWebhook(changed, signature)).toThrow(
        UnauthorizedException,
      );
    });

    it.each([
      ['text that is not JSON', 'not json'],
      ['null', 'null'],
      ['no order', { ...event, orderId: '' }],
      ['no transaction', { ...event, transactionId: undefined }],
      ['a status that is not text', { ...event, status: 1 }],
      ['a refund', { ...event, type: 'Refund' }],
    ])('answers 400 for %s', (_label, body) => {
      expect(() => provider.parseWebhook(...signed(body))).toThrow(
        new BadRequestException('Invalid EdfaPay webhook payload'),
      );
    });

    it.each([
      ['Approved', 'paid'],
      ['SUCCESS', 'paid'],
      ['Declined', 'failed'],
      ['failed', 'failed'],
      ['Cancelled', 'failed'],
      ['canceled', 'failed'],
      ['Expired', 'failed'],
      ['Pending', 'pending'],
      ['REDIRECT', 'pending'],
      ['Refunded', 'unsupported'],
    ])('maps the status %s to %s', (status, outcome) => {
      expect(provider.parseWebhook(...signed({ ...event, status }))).toEqual(
        expect.objectContaining({ providerStatus: status, outcome }),
      );
    });

    it.each([
      ['12.50', 1250],
      ['12.5', 1250],
      [12.5, 1250],
      ['12', 1200],
      ['0.01', 1],
      ['12.505', null],
      ['-12.50', null],
      ['1e3', null],
      ['', null],
    ])('reads the amount %p as %p halalas', (amount, amountHalalas) => {
      expect(provider.parseWebhook(...signed({ ...event, amount }))).toEqual(
        expect.objectContaining({ amountHalalas }),
      );
    });

    it.each([
      [682, 'SAR'],
      ['682', 'SAR'],
      [840, '840'],
    ])('reads the currency code %p as %p', (currencyCode, currency) => {
      expect(
        provider.parseWebhook(...signed({ ...event, currencyCode })),
      ).toEqual(expect.objectContaining({ currency }));
    });
  });
});
