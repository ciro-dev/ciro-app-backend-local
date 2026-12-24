import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { createHash, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import { firstValueFrom } from 'rxjs';
import { UsersService } from '../../users/users.service';
import type { SystemAccountCode } from '../../wallet/schemas/ledger-account.schema';
import type {
  PaymentProvider,
  PaymentStartOutcome,
  PaymentStatusCheck,
  PreparePaymentInput,
  PreparedPayment,
} from '../payment-provider';
import type { PaymentDocument } from '../schemas/payment.schema';

/*
 * EdfaPay Checkout (api.edfapay.com), as EdfaPay documents it in the public
 * Postman collection "Edfapay Checkout Integration":
 * https://documenter.gw.postman.com/api/collections/21813149/2s9Y5SX6Xs
 * Every request is signed with the merchant password, which is never sent.
 */

export const DEFAULT_EDFAPAY_PAYMENT_URL =
  'https://api.edfapay.com/payment/initiate';
const REQUEST_TIMEOUT_MS = 15_000;
/** Payments are in SAR only, because the wallet holds SAR only. */
const CURRENCY = 'SAR';
/** Ciro sells in Saudi Arabia; Ciro does not collect the payer's address. */
const PAYER_COUNTRY = 'SA';
/** EdfaPay's limits on the payer fields. */
const NAME_MAX = 32;
const PHONE_MAX = 32;
/** EdfaPay payment ids are UUIDs. Anything else is not kept. */
const GATEWAY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ORDER_ID_MAX = 255;

interface EdfaPayGateway {
  clientKey: string;
  password: string;
  paymentUrl: string;
  statusUrl: string;
  returnUrl: string;
}

/** What `prepare` checked, for `start`. */
export interface EdfaPayCheckout {
  gateway: EdfaPayGateway;
  payer: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    ip?: string;
  };
  description: string;
}

/** A callback whose hash checked out. */
export interface EdfaPayCallbackEvent {
  orderId: string;
  providerTransactionId: string;
  /** As EdfaPay sent it, such as 'SETTLED'. */
  providerStatus: string;
  outcome: 'paid' | 'failed' | 'pending' | 'refund' | 'unsupported';
  /** Null when the amount is not a valid SAR amount. */
  amountHalalas: number | null;
  currency: string;
}

/**
 * A callback is acted on only when its hash checks out. Otherwise the
 * EdfaPay payment id it names is only a hint, for the status request.
 */
export type EdfaPayCallbackCheck =
  | { verified: true; event: EdfaPayCallbackEvent }
  | { verified: false; gatewayPaymentId?: string };

type Fields = Record<string, unknown>;

function md5(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

function sha1(value: string): string {
  return createHash('sha1').update(value, 'utf8').digest('hex');
}

function reverse(value: string): string {
  return [...value].reverse().join('');
}

/**
 * The hash EdfaPay asks of a request: the SHA1 of the MD5 of the parts and
 * the password, uppercased.
 */
export function edfaPayRequestHash(
  parts: readonly string[],
  password: string,
): string {
  return sha1(md5([...parts, password].join('').toUpperCase()));
}

/**
 * The hash of a card callback: the MD5 of the reversed email, the password,
 * the transaction id and the reversed first 6 and last 4 characters of the
 * card mask, uppercased, as EdfaPay's formula takes them from the `card`
 * field. The card part is empty when the callback has no card.
 */
export function edfaPayCardCallbackHash(
  email: string,
  password: string,
  transId: string,
  cardMask?: string,
): string {
  const mask = cardMask ?? '';
  const card = mask.slice(0, 6) + mask.slice(-4);
  return md5(
    `${reverse(email)}${password}${transId}${reverse(card)}`.toUpperCase(),
  );
}

/** Halalas as EdfaPay writes SAR: 1250 is "12.50". */
export function formatSarAmount(halalas: number): string {
  const whole = Math.floor(halalas / 100);
  return `${whole}.${String(halalas % 100).padStart(2, '0')}`;
}

function amountToHalalas(amount: unknown): number | null {
  if (
    (typeof amount !== 'number' && typeof amount !== 'string') ||
    !/^\d+(?:\.\d{1,2})?$/.test(String(amount).trim())
  ) {
    return null;
  }
  const [whole, fraction = ''] = String(amount).trim().split('.');
  const halalas = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(halalas) ? halalas : null;
}

function hashesMatch(received: string, expected: string): boolean {
  const given = received.trim().toLowerCase();
  const wanted = expected.toLowerCase();
  return (
    /^[a-f\d]+$/.test(given) &&
    given.length === wanted.length &&
    timingSafeEqual(Buffer.from(given), Buffer.from(wanted))
  );
}

/** A field exactly as sent, for a hash. Undefined when missing or empty. */
function raw(fields: Fields, name: string): string | undefined {
  const value = fields[name];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A status word, trimmed and uppercased. Empty when missing. */
function word(fields: Fields, name: string): string {
  return (raw(fields, name) ?? '').trim().toUpperCase();
}

function gatewayId(value: string | undefined): string | undefined {
  const id = value?.trim();
  return id && GATEWAY_ID_PATTERN.test(id) ? id : undefined;
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function isEdfaPayCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'edfapay.com' || url.hostname.endsWith('.edfapay.com'))
    );
  } catch {
    return false;
  }
}

/** EdfaPay wraps answers as { statusCode, responseBody }; the body may be JSON text. */
function unwrap(data: unknown): {
  statusCode: number | undefined;
  body: unknown;
} {
  if (!data || typeof data !== 'object')
    return { statusCode: undefined, body: data };
  const { statusCode, responseBody } = data as {
    statusCode?: unknown;
    responseBody?: unknown;
  };
  let body: unknown = responseBody ?? data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body) as unknown;
    } catch {
      // Plain text, such as "Order Not Found."
    }
  }
  return {
    statusCode: typeof statusCode === 'number' ? statusCode : undefined,
    body,
  };
}

function isOrderNotFound(data: unknown): boolean {
  const { body } = unwrap(data);
  const message =
    typeof data === 'string' ? data : typeof body === 'string' ? body : '';
  return /order not found/i.test(message);
}

function readRedirectUrl(data: unknown): string | undefined {
  for (const candidate of [unwrap(data).body, data]) {
    if (candidate && typeof candidate === 'object') {
      const url = (candidate as { redirect_url?: unknown }).redirect_url;
      if (typeof url === 'string' && url.trim()) return url.trim();
    }
  }
  return undefined;
}

/** EdfaPay's own words for a refusal, without anything about the payer. */
function describeRefusal(data: unknown): string {
  const { body } = unwrap(data);
  const source = (body && typeof body === 'object' ? body : {}) as Record<
    string,
    unknown
  >;
  const words = ['result', 'error_code', 'error_message', 'message', 'error']
    .map((key) => asText(source[key]))
    .filter(Boolean)
    .join('; ');
  return (words || 'no checkout page in the answer')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 250);
}

function splitName(name: string): { firstName: string; lastName: string } {
  const [first, ...rest] = name.trim().split(/\s+/);
  return {
    firstName: first.slice(0, NAME_MAX),
    // EdfaPay asks for both; a one-word name is sent in both.
    lastName: (rest.join(' ') || first).slice(0, NAME_MAX),
  };
}

function payerIp(ip: string | undefined): string | undefined {
  const plain = ip?.startsWith('::ffff:') ? ip.slice(7) : ip;
  return plain && isIP(plain) ? plain : undefined;
}

function cardOutcome(
  action: string,
  result: string,
  status: string,
): EdfaPayCallbackEvent['outcome'] {
  if (
    ['REFUND', 'CREDITVOID', 'REVERSAL'].includes(action) ||
    ['REFUND', 'REFUNDED', 'REVERSAL', 'REVERSED'].includes(status)
  ) {
    return 'refund';
  }
  if (result === 'SUCCESS' && status === 'SETTLED') return 'paid';
  if (result === 'DECLINED' || status === 'DECLINED') return 'failed';
  if (
    result === 'REDIRECT' ||
    status === 'REDIRECT' ||
    status === 'PENDING' ||
    status.startsWith('3DS')
  ) {
    return 'pending';
  }
  return 'unsupported';
}

function walletOutcome(
  type: string,
  status: string,
): EdfaPayCallbackEvent['outcome'] {
  if (type === 'REFUND') return 'refund';
  if (status === 'SUCCESS') return type === 'SALE' ? 'paid' : 'unsupported';
  if (status === 'FAIL' || status === 'FAILED') return 'failed';
  return 'unsupported';
}

/**
 * The only EdfaPay client: the hosted checkout page, its callbacks and its
 * status request. Nothing outside the payments module calls EdfaPay.
 */
@Injectable()
export class EdfaPayProvider implements PaymentProvider<EdfaPayCheckout> {
  readonly name = 'edfapay';
  readonly ledgerAccount: SystemAccountCode = 'gateway_clearing';
  private readonly logger = new Logger(EdfaPayProvider.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly users: UsersService,
  ) {}

  async prepare(
    input: PreparePaymentInput,
  ): Promise<PreparedPayment<EdfaPayCheckout>> {
    const gateway = this.gateway();
    const user = await this.users.findById(input.userId);
    if (!user) throw new NotFoundException('User not found');
    const email = input.email ?? user.email;
    if (!email) {
      throw new BadRequestException(
        'An email address is required to start an EdfaPay checkout',
      );
    }
    const phone = (user.phoneNumber ?? '')
      .replace(/\D/g, '')
      .slice(0, PHONE_MAX);
    if (!user.name?.trim() || !phone) {
      throw new BadRequestException(
        'A name and phone number are required to start an EdfaPay checkout',
      );
    }
    return {
      data: {
        gateway,
        payer: {
          ...splitName(user.name),
          email,
          phone,
          ip: payerIp(input.payerIp),
        },
        description: input.description,
      },
      payerEmail: email,
    };
  }

  async start(
    payment: PaymentDocument,
    { gateway, payer, description }: EdfaPayCheckout,
  ): Promise<PaymentStartOutcome> {
    const amount = formatSarAmount(payment.amountHalalas);
    const fields: Record<string, string> = {
      action: 'SALE',
      edfa_merchant_id: gateway.clientKey,
      order_id: payment.orderId,
      order_amount: amount,
      order_currency: CURRENCY,
      order_description: description,
      req_token: 'N',
      payer_first_name: payer.firstName,
      payer_last_name: payer.lastName,
      payer_email: payer.email,
      payer_phone: payer.phone,
      payer_country: PAYER_COUNTRY,
      ...(payer.ip ? { payer_ip: payer.ip } : {}),
      term_url_3ds: gateway.returnUrl,
      auth: 'N',
      recurring_init: 'N',
      hash: edfaPayRequestHash(
        [payment.orderId, amount, CURRENCY, description],
        gateway.password,
      ),
    };
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) {
      form.append(name, value);
    }

    let response: unknown;
    try {
      const result = await firstValueFrom(
        this.http.post<unknown>(gateway.paymentUrl, form, {
          timeout: REQUEST_TIMEOUT_MS,
        }),
      );
      response = result.data;
    } catch (error) {
      const providerStatus = isAxiosError(error)
        ? error.response?.status
        : undefined;
      const errorCode = isAxiosError(error) ? error.code : undefined;
      const errorMessage = (
        error instanceof Error ? error.message : 'Unknown error'
      )
        .replace(/[\r\n]/g, ' ')
        .slice(0, 250);
      this.logger.error(
        `EdfaPay checkout initialization failed for order ${payment.orderId}; ` +
          `providerStatus=${providerStatus ?? 'no-response'}, ` +
          `code=${errorCode ?? 'none'}, error=${errorMessage}`,
      );

      // A 4xx is a definite refusal, except a timeout (408) or a conflict
      // (409): the order may exist at EdfaPay then.
      if (
        providerStatus !== undefined &&
        providerStatus >= 400 &&
        providerStatus < 500 &&
        providerStatus !== 408 &&
        providerStatus !== 409
      ) {
        return {
          kind: 'rejected',
          reason: `EdfaPay rejected checkout initialization with HTTP ${providerStatus}`,
          message: 'EdfaPay rejected checkout initialization',
        };
      }
      return {
        kind: 'unknown',
        reason:
          'EdfaPay checkout response was not received; awaiting provider notification',
        message:
          'EdfaPay checkout outcome is unknown; check the payment status',
      };
    }

    const redirectUrl = readRedirectUrl(response);
    if (redirectUrl && isEdfaPayCheckoutUrl(redirectUrl)) {
      return { kind: 'redirect', url: redirectUrl };
    }
    if (redirectUrl) {
      this.logger.error(
        `EdfaPay returned a checkout page outside edfapay.com for order ${payment.orderId}`,
      );
      return {
        kind: 'unknown',
        reason:
          'EdfaPay checkout page is not on edfapay.com; awaiting provider notification',
        message: 'Unable to confirm EdfaPay checkout initialization',
      };
    }
    this.logger.error(
      `EdfaPay answered without a checkout page for order ${payment.orderId}: ${describeRefusal(response)}`,
    );
    return {
      kind: 'rejected',
      reason: 'EdfaPay answered without a checkout page',
      message: 'EdfaPay rejected checkout initialization',
    };
  }

  /**
   * The order a callback is about: `order_id` on card callbacks and
   * `order_number` on the others. 400 when it names none.
   */
  callbackOrderId(fields: Fields): string {
    const orderId = raw(fields, 'order_id') ?? raw(fields, 'order_number');
    if (!orderId || orderId.length > ORDER_ID_MAX) {
      throw new BadRequestException('Invalid EdfaPay callback');
    }
    return orderId;
  }

  /**
   * Checks a callback's hash, in one of the two documented shapes: a card
   * callback (`trans_id`) or an Apple Pay one (`id`). The payment is the one
   * the callback names.
   */
  verifyCallback(
    fields: Fields,
    payment: PaymentDocument,
  ): EdfaPayCallbackCheck {
    const password = this.config.get<string>('EDFAPAY_PASSWORD', '');
    if (!password) {
      throw new ServiceUnavailableException('EdfaPay is not configured');
    }
    const transId = raw(fields, 'trans_id');
    if (transId !== undefined) {
      return this.verifyCardCallback(fields, payment, transId, password);
    }
    const publicId = raw(fields, 'id');
    if (publicId !== undefined) {
      return this.verifyWalletCallback(fields, payment, publicId, password);
    }
    return { verified: false };
  }

  /**
   * Asks EdfaPay about a payment, by the EdfaPay payment id it confirmed or
   * the ids callbacks named. EdfaPay's status request needs that id.
   */
  async checkStatus(payment: PaymentDocument): Promise<PaymentStatusCheck> {
    let gateway: EdfaPayGateway;
    try {
      gateway = this.gateway();
    } catch {
      return { outcome: 'unknown', reason: 'EdfaPay is not configured' };
    }
    const candidates = [
      ...new Set(
        [
          payment.providerTransactionId,
          ...[...(payment.gatewayIdHints ?? [])].reverse(),
        ]
          .map((id) => gatewayId(id))
          .filter((id): id is string => id !== undefined),
      ),
    ];
    if (candidates.length === 0) {
      return {
        outcome: 'unknown',
        reason: 'No EdfaPay payment id is known for this payment yet',
      };
    }

    let unknown: PaymentStatusCheck | undefined;
    for (const candidate of candidates) {
      const answer = await this.requestStatus(gateway, payment, candidate);
      if (answer.outcome === 'unknown') unknown = answer;
      else if (answer.outcome !== 'not_found') return answer;
    }
    return unknown ?? { outcome: 'not_found' };
  }

  private verifyCardCallback(
    fields: Fields,
    payment: PaymentDocument,
    transId: string,
    password: string,
  ): EdfaPayCallbackCheck {
    const hash = raw(fields, 'hash');
    const expected =
      payment.payerEmail &&
      edfaPayCardCallbackHash(
        payment.payerEmail,
        password,
        transId,
        raw(fields, 'card'),
      );
    if (!hash || !expected || !hashesMatch(hash, expected)) {
      return { verified: false, gatewayPaymentId: gatewayId(transId) };
    }
    const action = word(fields, 'action');
    const result = word(fields, 'result');
    const status = word(fields, 'status');
    return {
      verified: true,
      event: {
        orderId: payment.orderId,
        providerTransactionId: transId.trim(),
        providerStatus: status || result || action || 'UNKNOWN',
        outcome: cardOutcome(action, result, status),
        amountHalalas: amountToHalalas(raw(fields, 'amount')),
        currency: word(fields, 'currency'),
      },
    };
  }

  private verifyWalletCallback(
    fields: Fields,
    payment: PaymentDocument,
    publicId: string,
    password: string,
  ): EdfaPayCallbackCheck {
    const hash = raw(fields, 'hash');
    const parts = [
      publicId,
      ...[
        'order_number',
        'order_amount',
        'order_currency',
        'order_description',
      ].map((name) => raw(fields, name) ?? ''),
    ];
    if (!hash || !hashesMatch(hash, edfaPayRequestHash(parts, password))) {
      return { verified: false, gatewayPaymentId: gatewayId(publicId) };
    }
    const type = word(fields, 'type');
    const status = word(fields, 'status');
    return {
      verified: true,
      event: {
        orderId: payment.orderId,
        providerTransactionId: publicId.trim(),
        providerStatus: status || type || 'UNKNOWN',
        outcome: walletOutcome(type, status),
        amountHalalas: amountToHalalas(raw(fields, 'order_amount')),
        currency: word(fields, 'order_currency'),
      },
    };
  }

  private async requestStatus(
    gateway: EdfaPayGateway,
    payment: PaymentDocument,
    gatewayPaymentId: string,
  ): Promise<PaymentStatusCheck> {
    let data: unknown;
    try {
      const result = await firstValueFrom(
        this.http.post<unknown>(
          gateway.statusUrl,
          {
            order_id: payment.orderId,
            merchant_id: gateway.clientKey,
            gway_Payment_id: gatewayPaymentId,
            hash: edfaPayRequestHash([gatewayPaymentId], gateway.password),
          },
          { timeout: REQUEST_TIMEOUT_MS },
        ),
      );
      data = result.data;
    } catch (error) {
      const providerStatus = isAxiosError(error)
        ? error.response?.status
        : undefined;
      if (
        providerStatus === 400 &&
        isAxiosError(error) &&
        isOrderNotFound(error.response?.data)
      ) {
        return { outcome: 'not_found' };
      }
      this.logger.warn(
        `EdfaPay status request failed for order ${payment.orderId}; ` +
          `providerStatus=${providerStatus ?? 'no-response'}`,
      );
      return {
        outcome: 'unknown',
        reason: `EdfaPay status request failed with ${providerStatus === undefined ? 'no response' : `HTTP ${providerStatus}`}`,
      };
    }

    if (isOrderNotFound(data)) return { outcome: 'not_found' };
    const { statusCode, body } = unwrap(data);
    if (
      (statusCode !== undefined && statusCode !== 200) ||
      !body ||
      typeof body !== 'object'
    ) {
      return {
        outcome: 'unknown',
        reason: 'EdfaPay status answer could not be read',
      };
    }
    const answer = body as {
      status?: unknown;
      payment_id?: unknown;
      order?: unknown;
    };
    const order = (
      answer.order && typeof answer.order === 'object' ? answer.order : {}
    ) as { number?: unknown; amount?: unknown; currency?: unknown };
    if (asText(order.number) !== payment.orderId) {
      return {
        outcome: 'unknown',
        reason: 'EdfaPay status answer is about another order',
      };
    }
    const providerStatus = asText(answer.status);
    const providerTransactionId =
      gatewayId(asText(answer.payment_id)) ?? gatewayPaymentId;
    switch (providerStatus.toLowerCase()) {
      case 'settled':
        return {
          outcome: 'paid',
          providerStatus,
          providerTransactionId,
          amountHalalas: amountToHalalas(order.amount),
          currency: asText(order.currency).toUpperCase(),
        };
      case 'declined':
        return { outcome: 'failed', providerStatus, providerTransactionId };
      case '':
        return {
          outcome: 'unknown',
          reason: 'EdfaPay status answer has no status',
        };
      default:
        return { outcome: 'pending', providerStatus, providerTransactionId };
    }
  }

  /** 503 when EdfaPay is not configured. */
  private gateway(): EdfaPayGateway {
    const clientKey = this.config.get<string>('EDFAPAY_CLIENT_KEY', '').trim();
    const password = this.config.get<string>('EDFAPAY_PASSWORD', '');
    const returnUrl = this.config.get<string>('EDFAPAY_RETURN_URL', '').trim();
    const paymentUrl = (
      this.config.get<string>('EDFAPAY_PAYMENT_URL', '').trim() ||
      DEFAULT_EDFAPAY_PAYMENT_URL
    ).replace(/\/+$/, '');
    if (!clientKey || !password || !returnUrl) {
      throw new ServiceUnavailableException(
        'EdfaPay checkout is not configured',
      );
    }
    return {
      clientKey,
      password,
      paymentUrl,
      // The status request sits next to initiate: /payment/status.
      statusUrl: new URL('status', paymentUrl).toString(),
      returnUrl,
    };
  }
}
