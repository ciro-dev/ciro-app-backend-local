import {
  BadRequestException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { of, throwError } from 'rxjs';
import { UsersService } from '../../users/users.service';
import { PaymentStatus } from '../enums/payment-status.enum';
import type { PaymentDocument } from '../schemas/payment.schema';
import {
  DEFAULT_EDFAPAY_PAYMENT_URL,
  edfaPayCardCallbackHash,
  EdfaPayProvider,
  edfaPayRequestHash,
  formatSarAmount,
} from './edfapay.provider';

const md5 = (value: string) => createHash('md5').update(value).digest('hex');
const sha1 = (value: string) => createHash('sha1').update(value).digest('hex');

const clientKey = '6f0b9c7e-0d4b-4c7a-9a55-2f4e3c1b8d21';
const password = 'test-password';
const returnUrl = 'https://client.test/payment/return';
const userId = '507f1f77bcf86cd799439011';
const orderId = '90f492bb-e1b1-4689-b011-27dc0d196b15';
const gatewayPaymentId = '79c4f34b-781a-4a47-9c52-62ba4c99c8dc';
const payerEmail = 'user@example.test';
const checkoutPage = 'https://pay.edfapay.com/merchant/checkout/test-session';
const statusUrl = 'https://api.edfapay.com/payment/status';

/** An axios error as `isAxiosError` sees it. No status means no answer. */
function axiosError(status?: number, data?: unknown) {
  return Object.assign(
    new Error(
      status === undefined
        ? 'timeout of 15000ms exceeded'
        : `Request failed with status code ${status}`,
    ),
    {
      isAxiosError: true,
      response: status === undefined ? undefined : { status, data },
      code: status === undefined ? 'ECONNABORTED' : 'ERR_BAD_REQUEST',
    },
  );
}

describe('EdfaPay hashes', () => {
  it('signs a request as EdfaPay documents it: SHA1 of the MD5 of the uppercased parts and password', () => {
    expect(
      edfaPayRequestHash(['order-1', '12.50', 'SAR', 'Top up'], 'pw'),
    ).toBe(sha1(md5('ORDER-112.50SARTOP UPPW')));
  });

  it('signs a card callback as EdfaPay documents it', () => {
    // reverse(email) + password + trans_id + reverse(first 6 + last 4 of card)
    expect(
      edfaPayCardCallbackHash(
        'user@example.test',
        'pw',
        'trans-1',
        '512345****2346',
      ),
    ).toBe(md5('TSET.ELPMAXE@RESU' + 'PW' + 'TRANS-1' + '6432543215'));
  });

  it('leaves the card part empty for a callback without a card', () => {
    expect(edfaPayCardCallbackHash('user@example.test', 'pw', 'trans-1')).toBe(
      md5('TSET.ELPMAXE@RESUPWTRANS-1'),
    );
  });

  it.each([
    [1250, '12.50'],
    [5, '0.05'],
    [100, '1.00'],
    [123456, '1234.56'],
  ])('writes %i halalas as "%s"', (halalas, text) => {
    expect(formatSarAmount(halalas)).toBe(text);
  });
});

describe('EdfaPayProvider', () => {
  let http: { post: jest.Mock };
  let values: Record<string, string>;
  let user: Record<string, unknown>;
  let users: { findById: jest.Mock };
  let provider: EdfaPayProvider;

  const payment = (overrides: Record<string, unknown> = {}) =>
    ({
      _id: 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c',
      user: userId,
      purpose: 'wallet_top_up',
      provider: 'edfapay',
      orderId,
      amountHalalas: 1250,
      payerEmail,
      status: PaymentStatus.PENDING,
      ...overrides,
    }) as unknown as PaymentDocument;
  const input = {
    userId,
    purpose: 'wallet_top_up',
    amountHalalas: 1250,
    idempotencyKey: 'request-key',
    description: 'Ciro wallet top-up',
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    http = { post: jest.fn() };
    values = {
      EDFAPAY_CLIENT_KEY: clientKey,
      EDFAPAY_PASSWORD: password,
      EDFAPAY_RETURN_URL: returnUrl,
    };
    const config = {
      get: jest.fn(
        (key: string, fallback?: unknown) => values[key] ?? fallback,
      ),
    } as unknown as ConfigService;
    user = {
      _id: userId,
      name: 'Sara Al Harbi',
      email: payerEmail,
      phoneNumber: '+966 50 000 0000',
    };
    users = { findById: jest.fn(() => Promise.resolve(user)) };
    provider = new EdfaPayProvider(
      http as unknown as HttpService,
      config,
      users as unknown as UsersService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('brings its money into gateway_clearing, the EdfaPay account', () => {
    expect(provider.ledgerAccount).toBe('gateway_clearing');
  });

  describe('prepare', () => {
    it.each(['EDFAPAY_CLIENT_KEY', 'EDFAPAY_PASSWORD', 'EDFAPAY_RETURN_URL'])(
      'answers 503 without %s, before looking the user up',
      async (name) => {
        delete values[name];

        await expect(provider.prepare(input)).rejects.toThrow(
          new ServiceUnavailableException('EdfaPay checkout is not configured'),
        );
        expect(users.findById).not.toHaveBeenCalled();
      },
    );

    it('answers 404 for an unknown user', async () => {
      users.findById.mockResolvedValue(null);

      await expect(provider.prepare(input)).rejects.toThrow(
        new NotFoundException('User not found'),
      );
    });

    it('answers 400 without an email', async () => {
      delete user.email;

      await expect(provider.prepare(input)).rejects.toThrow(
        new BadRequestException(
          'An email address is required to start an EdfaPay checkout',
        ),
      );
    });

    it.each([
      ['no name', { name: '  ' }],
      ['no phone number', { phoneNumber: undefined }],
      ['a phone number without digits', { phoneNumber: '---' }],
    ])('answers 400 for a user with %s', async (_label, change) => {
      Object.assign(user, change);

      await expect(provider.prepare(input)).rejects.toThrow(
        new BadRequestException(
          'A name and phone number are required to start an EdfaPay checkout',
        ),
      );
    });

    it('prepares the payer, and keeps the email for the callbacks', async () => {
      await expect(provider.prepare(input)).resolves.toEqual({
        data: {
          gateway: {
            clientKey,
            password,
            paymentUrl: DEFAULT_EDFAPAY_PAYMENT_URL,
            statusUrl,
            returnUrl,
          },
          payer: {
            firstName: 'Sara',
            lastName: 'Al Harbi',
            email: payerEmail,
            phone: '966500000000',
          },
          description: 'Ciro wallet top-up',
        },
        payerEmail,
      });
    });

    it('uses the email the caller gives', async () => {
      const prepared = await provider.prepare({
        ...input,
        email: 'other@example.test',
      });

      expect(prepared.payerEmail).toBe('other@example.test');
      expect(prepared.data.payer.email).toBe('other@example.test');
    });

    it('sends a one-word name as both first and last name', async () => {
      user.name = 'Sara';

      const { data } = await provider.prepare(input);

      expect(data.payer).toMatchObject({ firstName: 'Sara', lastName: 'Sara' });
    });

    it.each([
      ['::ffff:203.0.113.7', '203.0.113.7'],
      ['203.0.113.7', '203.0.113.7'],
      ['2001:db8::1', '2001:db8::1'],
      ['not-an-ip', undefined],
      [undefined, undefined],
    ])('sends the payer IP %s as %s', async (payerIp, sent) => {
      const { data } = await provider.prepare({ ...input, payerIp });

      expect(data.payer.ip).toBe(sent);
    });

    it('uses the payment URL setting, with the status request next to it', async () => {
      values.EDFAPAY_PAYMENT_URL =
        'https://sandbox.edfapay.com/payment/initiate/';

      const { data } = await provider.prepare(input);

      expect(data.gateway).toMatchObject({
        paymentUrl: 'https://sandbox.edfapay.com/payment/initiate',
        statusUrl: 'https://sandbox.edfapay.com/payment/status',
      });
    });
  });

  describe('start', () => {
    const checkout = async (payerIp?: string) =>
      (await provider.prepare({ ...input, payerIp })).data;
    const sentFields = () =>
      Object.fromEntries((http.post.mock.calls[0][1] as FormData).entries());

    beforeEach(() => {
      http.post.mockReturnValue(of({ data: { redirect_url: checkoutPage } }));
    });

    it('posts the documented form fields, signed with the password', async () => {
      await expect(
        provider.start(payment(), await checkout('203.0.113.7')),
      ).resolves.toEqual({ kind: 'redirect', url: checkoutPage });

      expect(http.post).toHaveBeenCalledWith(
        DEFAULT_EDFAPAY_PAYMENT_URL,
        expect.any(FormData),
        { timeout: 15_000 },
      );
      expect(sentFields()).toEqual({
        action: 'SALE',
        edfa_merchant_id: clientKey,
        order_id: orderId,
        order_amount: '12.50',
        order_currency: 'SAR',
        order_description: 'Ciro wallet top-up',
        req_token: 'N',
        payer_first_name: 'Sara',
        payer_last_name: 'Al Harbi',
        payer_email: payerEmail,
        payer_phone: '966500000000',
        payer_country: 'SA',
        payer_ip: '203.0.113.7',
        term_url_3ds: returnUrl,
        auth: 'N',
        recurring_init: 'N',
        hash: sha1(
          md5(`${orderId}12.50SARCiro wallet top-up${password}`.toUpperCase()),
        ),
      });
      expect(Object.values(sentFields())).not.toContain(password);
    });

    it('leaves payer_ip out when the IP is unknown', async () => {
      await provider.start(payment(), await checkout());

      expect(sentFields()).not.toHaveProperty('payer_ip');
    });

    it.each([
      [
        'an object',
        { statusCode: 200, responseBody: { redirect_url: checkoutPage } },
      ],
      [
        'JSON text',
        {
          statusCode: 200,
          responseBody: JSON.stringify({ redirect_url: checkoutPage }),
        },
      ],
    ])(
      'reads a checkout page wrapped in responseBody as %s',
      async (_label, data) => {
        http.post.mockReturnValue(of({ data }));

        await expect(
          provider.start(payment(), await checkout()),
        ).resolves.toEqual({ kind: 'redirect', url: checkoutPage });
      },
    );

    it.each([400, 401, 422])('treats HTTP %i as a refusal', async (status) => {
      http.post.mockReturnValue(throwError(() => axiosError(status)));

      await expect(
        provider.start(payment(), await checkout()),
      ).resolves.toEqual({
        kind: 'rejected',
        reason: `EdfaPay rejected checkout initialization with HTTP ${status}`,
        message: 'EdfaPay rejected checkout initialization',
      });
    });

    it.each([408, 409, 500, 503, undefined])(
      'keeps the outcome unknown for HTTP %s, as the order may exist',
      async (status) => {
        http.post.mockReturnValue(throwError(() => axiosError(status)));

        await expect(
          provider.start(payment(), await checkout()),
        ).resolves.toEqual({
          kind: 'unknown',
          reason:
            'EdfaPay checkout response was not received; awaiting provider notification',
          message:
            'EdfaPay checkout outcome is unknown; check the payment status',
        });
      },
    );

    it.each([
      'https://pay.example.test/checkout',
      'http://pay.edfapay.com/checkout',
      'https://edfapay.com.example.test/checkout',
      'not a url',
    ])('does not trust the checkout page %s', async (url) => {
      http.post.mockReturnValue(of({ data: { redirect_url: url } }));

      await expect(
        provider.start(payment(), await checkout()),
      ).resolves.toEqual({
        kind: 'unknown',
        reason:
          'EdfaPay checkout page is not on edfapay.com; awaiting provider notification',
        message: 'Unable to confirm EdfaPay checkout initialization',
      });
    });

    it('treats an answer without a checkout page as a refusal', async () => {
      http.post.mockReturnValue(
        of({ data: { result: 'ERROR', error_message: 'Invalid hash' } }),
      );

      await expect(
        provider.start(payment(), await checkout()),
      ).resolves.toEqual({
        kind: 'rejected',
        reason: 'EdfaPay answered without a checkout page',
        message: 'EdfaPay rejected checkout initialization',
      });
    });
  });

  describe('callbackOrderId', () => {
    it('reads order_id, which card callbacks send', () => {
      expect(provider.callbackOrderId({ order_id: orderId })).toBe(orderId);
    });

    it('reads order_number, which Apple Pay callbacks send', () => {
      expect(provider.callbackOrderId({ order_number: orderId })).toBe(orderId);
    });

    it.each([
      ['no order', {}],
      ['an empty order', { order_id: '' }],
      ['an order that is too long', { order_id: 'x'.repeat(256) }],
      ['an order that is not text', { order_id: { $ne: null } }],
    ])('answers 400 for %s', (_label, fields) => {
      expect(() => provider.callbackOrderId(fields)).toThrow(
        new BadRequestException('Invalid EdfaPay callback'),
      );
    });
  });

  describe('verifyCallback', () => {
    /** A card callback, signed as EdfaPay signs it. */
    const cardFields = (
      overrides: Record<string, string> = {},
      withCard = true,
    ) => {
      const fields: Record<string, string> = {
        action: 'SALE',
        result: 'SUCCESS',
        status: 'SETTLED',
        order_id: orderId,
        trans_id: gatewayPaymentId,
        ...(withCard ? { card: '512345****2346' } : {}),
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
    /** An Apple Pay callback, signed as EdfaPay signs it. */
    const walletFields = (overrides: Record<string, string> = {}) => {
      const fields: Record<string, string> = {
        id: gatewayPaymentId,
        order_number: orderId,
        order_amount: '12.50',
        order_currency: 'SAR',
        order_description: 'Ciro wallet top-up',
        type: 'sale',
        status: 'success',
        ...overrides,
      };
      const signed = [
        fields.id,
        fields.order_number,
        fields.order_amount,
        fields.order_currency,
        fields.order_description,
        password,
      ].join('');
      return { ...fields, hash: sha1(md5(signed.toUpperCase())) };
    };

    it('answers 503 without the password', () => {
      delete values.EDFAPAY_PASSWORD;

      expect(() => provider.verifyCallback(cardFields(), payment())).toThrow(
        new ServiceUnavailableException('EdfaPay is not configured'),
      );
    });

    it('verifies a paid card callback', () => {
      expect(provider.verifyCallback(cardFields(), payment())).toEqual({
        verified: true,
        event: {
          orderId,
          providerTransactionId: gatewayPaymentId,
          providerStatus: 'SETTLED',
          outcome: 'paid',
          amountHalalas: 1250,
          currency: 'SAR',
        },
      });
    });

    it('accepts the hash in capitals', () => {
      const fields = cardFields();

      expect(
        provider.verifyCallback(
          { ...fields, hash: fields.hash.toUpperCase() },
          payment(),
        ),
      ).toMatchObject({ verified: true });
    });

    it('verifies a card callback without a card', () => {
      expect(
        provider.verifyCallback(cardFields({}, false), payment()),
      ).toMatchObject({ verified: true, event: { outcome: 'paid' } });
    });

    it.each([
      [{ result: 'DECLINED', status: 'DECLINED' }, 'failed', 'DECLINED'],
      [
        { result: 'REDIRECT', status: '3DS/REDIRECT' },
        'pending',
        '3DS/REDIRECT',
      ],
      [{ result: 'SUCCESS', status: 'PENDING' }, 'pending', 'PENDING'],
      [{ action: 'REFUND', status: 'REFUND' }, 'refund', 'REFUND'],
      [{ result: 'SUCCESS', status: 'ODD' }, 'unsupported', 'ODD'],
    ])('reads card result %o as %s', (overrides, outcome, providerStatus) => {
      expect(
        provider.verifyCallback(cardFields(overrides), payment()),
      ).toMatchObject({ verified: true, event: { outcome, providerStatus } });
    });

    it.each([
      ['12.5', 1250],
      ['12', 1200],
      ['12.505', null],
      ['-12.50', null],
      ['1e3', null],
    ])('reads the amount "%s" as %s halalas', (amount, amountHalalas) => {
      expect(
        provider.verifyCallback(cardFields({ amount }), payment()),
      ).toMatchObject({ verified: true, event: { amountHalalas } });
    });

    it('keeps the payment id of a card callback with a wrong hash as a hint', () => {
      expect(
        provider.verifyCallback(
          { ...cardFields(), hash: 'f'.repeat(32) },
          payment(),
        ),
      ).toEqual({ verified: false, gatewayPaymentId });
    });

    it('does not verify a card callback signed for another payer email', () => {
      expect(
        provider.verifyCallback(
          cardFields(),
          payment({ payerEmail: 'other@example.test' }),
        ),
      ).toEqual({ verified: false, gatewayPaymentId });
    });

    it('cannot verify a card callback for a payment without a saved email', () => {
      expect(
        provider.verifyCallback(
          cardFields(),
          payment({ payerEmail: undefined }),
        ),
      ).toEqual({ verified: false, gatewayPaymentId });
    });

    it('does not keep a hint that is not a payment id', () => {
      expect(
        provider.verifyCallback(
          { ...cardFields({ trans_id: 'not an id; drop' }), hash: 'bad' },
          payment(),
        ),
      ).toEqual({ verified: false, gatewayPaymentId: undefined });
    });

    it('verifies a paid Apple Pay callback', () => {
      expect(provider.verifyCallback(walletFields(), payment())).toEqual({
        verified: true,
        event: {
          orderId,
          providerTransactionId: gatewayPaymentId,
          providerStatus: 'SUCCESS',
          outcome: 'paid',
          amountHalalas: 1250,
          currency: 'SAR',
        },
      });
    });

    it.each([
      [{ status: 'fail' }, 'failed'],
      [{ type: 'refund' }, 'refund'],
      [{ status: 'pending' }, 'unsupported'],
    ])('reads Apple Pay result %o as %s', (overrides, outcome) => {
      expect(
        provider.verifyCallback(walletFields(overrides), payment()),
      ).toMatchObject({ verified: true, event: { outcome } });
    });

    it('does not verify an Apple Pay callback whose amount was changed', () => {
      expect(
        provider.verifyCallback(
          { ...walletFields(), order_amount: '1.00' },
          payment(),
        ),
      ).toEqual({ verified: false, gatewayPaymentId });
    });

    it('names no payment id for a callback of neither shape', () => {
      expect(
        provider.verifyCallback(
          { order_id: orderId, status: 'SETTLED', hash: 'abc' },
          payment(),
        ),
      ).toEqual({ verified: false });
    });
  });

  describe('checkStatus', () => {
    const settled = {
      status: 'settled',
      payment_id: gatewayPaymentId,
      order: {
        number: orderId,
        amount: '12.50',
        currency: 'SAR',
        description: 'Ciro wallet top-up',
      },
    };
    const answer = (body: unknown) =>
      of({ data: { statusCode: 200, responseBody: body } });
    const notFound = () =>
      throwError(() =>
        axiosError(400, { statusCode: 400, responseBody: 'Order Not Found.' }),
      );
    const askedIds = () =>
      (http.post.mock.calls as [string, { gway_Payment_id: string }][]).map(
        ([, body]) => body.gway_Payment_id,
      );
    const confirmed = () =>
      payment({ providerTransactionId: gatewayPaymentId });

    it('asks nothing without a known EdfaPay payment id', async () => {
      await expect(provider.checkStatus(payment())).resolves.toEqual({
        outcome: 'unknown',
        reason: 'No EdfaPay payment id is known for this payment yet',
      });
      expect(http.post).not.toHaveBeenCalled();
    });

    it('asks nothing when EdfaPay is not configured', async () => {
      delete values.EDFAPAY_CLIENT_KEY;

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'unknown',
        reason: 'EdfaPay is not configured',
      });
      expect(http.post).not.toHaveBeenCalled();
    });

    it('sends the documented status request, signed with the password', async () => {
      http.post.mockReturnValue(answer(settled));

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'paid',
        providerStatus: 'settled',
        providerTransactionId: gatewayPaymentId,
        amountHalalas: 1250,
        currency: 'SAR',
      });
      expect(http.post).toHaveBeenCalledWith(
        statusUrl,
        {
          order_id: orderId,
          merchant_id: clientKey,
          gway_Payment_id: gatewayPaymentId,
          hash: sha1(md5(`${gatewayPaymentId}${password}`.toUpperCase())),
        },
        { timeout: 15_000 },
      );
    });

    it('reads a responseBody sent as JSON text', async () => {
      http.post.mockReturnValue(answer(JSON.stringify(settled)));

      await expect(provider.checkStatus(confirmed())).resolves.toMatchObject({
        outcome: 'paid',
      });
    });

    it.each([
      ['declined', 'failed'],
      ['pending', 'pending'],
      ['3DS', 'pending'],
    ])('reads the status "%s" as %s', async (status, outcome) => {
      http.post.mockReturnValue(answer({ ...settled, status }));

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome,
        providerStatus: status,
        providerTransactionId: gatewayPaymentId,
      });
    });

    it('does not trust an answer about another order', async () => {
      http.post.mockReturnValue(
        answer({ ...settled, order: { ...settled.order, number: 'other' } }),
      );

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'unknown',
        reason: 'EdfaPay status answer is about another order',
      });
    });

    it('answers unknown for an answer without a status', async () => {
      http.post.mockReturnValue(answer({ ...settled, status: '' }));

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'unknown',
        reason: 'EdfaPay status answer has no status',
      });
    });

    it('answers not_found for HTTP 400 "Order Not Found."', async () => {
      http.post.mockReturnValue(notFound());

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'not_found',
      });
    });

    it('answers not_found for "Order Not Found." inside a 2xx answer', async () => {
      http.post.mockReturnValue(
        of({ data: { statusCode: 400, responseBody: 'Order Not Found.' } }),
      );

      await expect(provider.checkStatus(confirmed())).resolves.toEqual({
        outcome: 'not_found',
      });
    });

    it.each([
      [undefined, 'EdfaPay status request failed with no response'],
      [500, 'EdfaPay status request failed with HTTP 500'],
      [401, 'EdfaPay status request failed with HTTP 401'],
    ])(
      'answers unknown when the request fails with %s',
      async (status, reason) => {
        http.post.mockReturnValue(throwError(() => axiosError(status)));

        await expect(provider.checkStatus(confirmed())).resolves.toEqual({
          outcome: 'unknown',
          reason,
        });
      },
    );

    it('tries the hints newest first, and keeps the payment id EdfaPay answers with', async () => {
      http.post
        .mockReturnValueOnce(notFound())
        .mockReturnValueOnce(answer({ ...settled, payment_id: 'old-id' }));

      await expect(
        provider.checkStatus(payment({ gatewayIdHints: ['old-id', 'new-id'] })),
      ).resolves.toMatchObject({
        outcome: 'paid',
        providerTransactionId: 'old-id',
      });
      expect(askedIds()).toEqual(['new-id', 'old-id']);
    });

    it('tries the confirmed id first, and each id once', async () => {
      http.post
        .mockReturnValueOnce(notFound())
        .mockReturnValueOnce(answer({ ...settled, status: 'pending' }));

      await expect(
        provider.checkStatus(
          payment({
            providerTransactionId: 'confirmed-id',
            gatewayIdHints: ['hint-id', 'confirmed-id'],
          }),
        ),
      ).resolves.toMatchObject({ outcome: 'pending' });
      expect(askedIds()).toEqual(['confirmed-id', 'hint-id']);
    });

    it('answers not_found when EdfaPay knows none of the ids', async () => {
      http.post.mockImplementation(() => notFound());

      await expect(
        provider.checkStatus(payment({ gatewayIdHints: ['a-id', 'b-id'] })),
      ).resolves.toEqual({ outcome: 'not_found' });
      expect(http.post).toHaveBeenCalledTimes(2);
    });

    it('prefers an unknown answer over not_found, so nothing is decided', async () => {
      http.post
        .mockReturnValueOnce(throwError(() => axiosError(500)))
        .mockReturnValueOnce(notFound());

      await expect(
        provider.checkStatus(payment({ gatewayIdHints: ['a-id', 'b-id'] })),
      ).resolves.toEqual({
        outcome: 'unknown',
        reason: 'EdfaPay status request failed with HTTP 500',
      });
    });

    it('skips a saved hint that is not a payment id', async () => {
      await expect(
        provider.checkStatus(payment({ gatewayIdHints: ['not an id'] })),
      ).resolves.toEqual({
        outcome: 'unknown',
        reason: 'No EdfaPay payment id is known for this payment yet',
      });
      expect(http.post).not.toHaveBeenCalled();
    });
  });
});
