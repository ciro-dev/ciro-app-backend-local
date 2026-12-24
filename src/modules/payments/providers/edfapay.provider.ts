import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { createHmac, timingSafeEqual } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { UsersService } from '../../users/users.service';
import type {
  PaymentProvider,
  PaymentStartOutcome,
  StartPaymentInput,
} from '../payment-provider';
import type { PaymentDocument } from '../schemas/payment.schema';

interface EdfaPayInitiateResponse {
  code: number;
  data?: { redirectUrl?: string };
}

interface EdfaPayWebhookBody {
  orderId: string;
  transactionId: string;
  amount: string | number;
  currencyCode: string | number;
  status: string;
  type: string;
}

/** What `prepare` checked, for `start`. */
export interface EdfaPayCheckout {
  gateway: {
    apiKey: string;
    baseUrl: string;
    successUrl: string;
    failureUrl: string;
  };
  customer: { name: string; email: string; phone: string };
}

/** A notification from EdfaPay whose signature and payload were checked. */
export interface EdfaPayWebhookEvent {
  orderId: string;
  providerTransactionId: string;
  /** As EdfaPay sent it, such as 'Approved'. */
  providerStatus: string;
  /** Null when the amount is not a valid SAR amount. */
  amountHalalas: number | null;
  /** 'SAR', or EdfaPay's currency code for any other currency. */
  currency: string;
  outcome: 'paid' | 'failed' | 'pending' | 'unsupported';
}

/** EdfaPay sends the ISO 4217 number of the currency. 682 is SAR. */
const SAR_CURRENCY_CODE = '682';
const PAID_STATUSES = ['APPROVED', 'SUCCESS'];
const FAILED_STATUSES = [
  'DECLINED',
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'EXPIRED',
];
const PENDING_STATUSES = ['PENDING', 'REDIRECT'];

function amountToHalalas(amount: unknown): number | null {
  if (
    (typeof amount !== 'number' && typeof amount !== 'string') ||
    !/^\d+(?:\.\d{1,2})?$/.test(String(amount))
  ) {
    return null;
  }
  const [whole, fraction = ''] = String(amount).split('.');
  const halalas = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(halalas) ? halalas : null;
}

export function edfaPayWebhookSignature(
  rawBody: Buffer,
  secret: string,
): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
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

function isValidWebhookBody(event: EdfaPayWebhookBody): boolean {
  return Boolean(
    event &&
    typeof event.orderId === 'string' &&
    event.orderId &&
    typeof event.transactionId === 'string' &&
    event.transactionId &&
    typeof event.status === 'string' &&
    typeof event.type === 'string' &&
    event.type.toLowerCase() === 'purchase',
  );
}

function outcomeOf(status: string): EdfaPayWebhookEvent['outcome'] {
  const upper = status.toUpperCase();
  if (PAID_STATUSES.includes(upper)) return 'paid';
  if (FAILED_STATUSES.includes(upper)) return 'failed';
  if (PENDING_STATUSES.includes(upper)) return 'pending';
  return 'unsupported';
}

/**
 * The only EdfaPay client: the hosted checkout page and its signed
 * notifications. Nothing outside the payments module calls EdfaPay.
 */
@Injectable()
export class EdfaPayProvider implements PaymentProvider<EdfaPayCheckout> {
  readonly name = 'edfapay';
  private readonly logger = new Logger(EdfaPayProvider.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly users: UsersService,
  ) {}

  async prepare(input: StartPaymentInput): Promise<EdfaPayCheckout> {
    const gateway = this.getGatewayConfig();
    const user = await this.users.findById(input.userId);
    if (!user) throw new NotFoundException('User not found');
    const email = input.email ?? user.email;
    if (!email) {
      throw new BadRequestException(
        'An email address is required to start an EdfaPay checkout',
      );
    }
    if (!user.name?.trim() || !user.phoneNumber?.trim()) {
      throw new BadRequestException(
        'A name and phone number are required to start an EdfaPay checkout',
      );
    }
    return {
      gateway,
      customer: { name: user.name, email, phone: user.phoneNumber },
    };
  }

  async start(
    payment: PaymentDocument,
    { gateway, customer }: EdfaPayCheckout,
  ): Promise<PaymentStartOutcome> {
    let response: EdfaPayInitiateResponse;
    try {
      const result = await firstValueFrom(
        this.http.post<EdfaPayInitiateResponse>(
          `${gateway.baseUrl}/payment-gateway/initiate`,
          {
            orderId: payment.orderId,
            currency: 'SAR',
            amount: (payment.amountHalalas / 100).toFixed(2),
            customerDetails: customer,
            auth: 'N',
            successUrl: gateway.successUrl,
            failureUrl: gateway.failureUrl,
          },
          {
            headers: { 'X-API-KEY': gateway.apiKey },
            timeout: 15_000,
          },
        ),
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

    const redirectUrl = response?.data?.redirectUrl;
    if (
      response?.code === 200 &&
      typeof redirectUrl === 'string' &&
      isEdfaPayCheckoutUrl(redirectUrl)
    ) {
      return { kind: 'redirect', url: redirectUrl };
    }
    this.logger.error(
      `EdfaPay returned an invalid checkout response for order ${payment.orderId}`,
    );
    const message = 'Unable to confirm EdfaPay checkout initialization';
    if (response?.code !== 200) {
      return {
        kind: 'rejected',
        reason: 'EdfaPay rejected checkout initialization',
        message,
      };
    }
    return {
      kind: 'unknown',
      reason:
        'EdfaPay checkout response was invalid; awaiting provider notification',
      message,
    };
  }

  /** Checks the signature and the payload. Throws when either is wrong. */
  parseWebhook(
    rawBody: Buffer,
    signature: string | undefined,
  ): EdfaPayWebhookEvent {
    const secret = this.config.get<string>('EDFAPAY_WEBHOOK_SECRET');
    if (!secret) {
      throw new ServiceUnavailableException(
        'EdfaPay webhook verification is not configured',
      );
    }
    if (
      !signature ||
      !/^[a-f\d]{64}$/i.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature, 'hex'),
        Buffer.from(edfaPayWebhookSignature(rawBody, secret), 'hex'),
      )
    ) {
      throw new UnauthorizedException('Invalid EdfaPay webhook signature');
    }

    let event: EdfaPayWebhookBody;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as EdfaPayWebhookBody;
    } catch {
      throw new BadRequestException('Invalid EdfaPay webhook payload');
    }
    if (!isValidWebhookBody(event)) {
      throw new BadRequestException('Invalid EdfaPay webhook payload');
    }

    const currencyCode = String(event.currencyCode);
    return {
      orderId: event.orderId,
      providerTransactionId: event.transactionId,
      providerStatus: event.status,
      amountHalalas: amountToHalalas(event.amount),
      currency: currencyCode === SAR_CURRENCY_CODE ? 'SAR' : currencyCode,
      outcome: outcomeOf(event.status),
    };
  }

  private getGatewayConfig(): EdfaPayCheckout['gateway'] {
    const apiKey = this.config.get<string>('EDFAPAY_API_KEY', '');
    const baseUrl = this.config.get<string>(
      'EDFAPAY_API_BASE_URL',
      'https://app-api.edfapay.com/api/v1',
    );
    const successUrl = this.config.get<string>('EDFAPAY_SUCCESS_URL', '');
    const failureUrl = this.config.get<string>('EDFAPAY_FAILURE_URL', '');
    if (!apiKey || !successUrl || !failureUrl) {
      throw new ServiceUnavailableException(
        'EdfaPay checkout is not configured',
      );
    }
    return {
      apiKey,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      successUrl,
      failureUrl,
    };
  }
}
