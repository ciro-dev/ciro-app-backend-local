import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { randomUUID, createHmac, timingSafeEqual } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { Types } from 'mongoose';
import { CreateCiroFuelPaymentDto } from './dto/create-ciro-fuel-payment.dto';
import { CiroFuelPaymentRepository } from './ciro-fuel-payment.repository';
import { CiroFuelPaymentStatus } from './enums/ciro-fuel-payment-status.enum';
import { CiroFuelPaymentDocument } from './schemas/ciro-fuel-payment.schema';
import { TransactionsService } from '../../transactions/transactions.service';
import { TransactionType } from '../../transactions/enum/transaction-type.enum';
import { WalletService } from '../../wallet/wallet.service';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { UsersService } from '../../users/users.service';

interface EdfaPayInitiateResponse {
  code: number;
  data?: { redirectUrl?: string };
}

interface EdfaPayWebhook {
  orderId: string;
  transactionId: string;
  amount: string | number;
  currencyCode: string | number;
  status: string;
  type: string;
}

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

@Injectable()
export class CiroFuelPaymentService {
  private readonly logger = new Logger(CiroFuelPaymentService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly payments: CiroFuelPaymentRepository,
    private readonly transactions: TransactionsService,
    private readonly wallet: WalletService,
    private readonly users: UsersService,
  ) {}

  async createCheckout(
    ownerId: string,
    idempotencyKey: string,
    dto: CreateCiroFuelPaymentDto,
  ) {
    const config = this.getGatewayConfig();
    const user = await this.users.findById(ownerId);
    if (!user) throw new NotFoundException('User not found');
    const email = dto.email ?? user.email;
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

    const { payment, created } = await this.payments.create({
      id: randomUUID(),
      owner: ownerId,
      orderId: randomUUID(),
      idempotencyKey,
      amountHalalas: dto.amountHalalas,
    });
    if (payment.amountHalalas !== dto.amountHalalas) {
      throw new ConflictException(
        'Idempotency key was already used with a different amount',
      );
    }

    await this.transactions.create({
      type: TransactionType.CIRO_FUEL_PAYMENT,
      transaction: payment._id,
    });

    if (!created) {
      if (payment.redirectUrl) return this.toCheckoutResponse(payment);
      if (payment.status !== CiroFuelPaymentStatus.INITIATING) {
        return this.toCheckoutResponse(payment);
      }
      throw new ConflictException(
        'Checkout initialization is already in progress for this idempotency key',
      );
    }

    let response: EdfaPayInitiateResponse;
    try {
      const result = await firstValueFrom(
        this.http.post<EdfaPayInitiateResponse>(
          `${config.baseUrl}/payment-gateway/initiate`,
          {
            orderId: payment.orderId,
            currency: 'SAR',
            amount: (payment.amountHalalas / 100).toFixed(2),
            customerDetails: {
              name: user.name,
              email,
              phone: user.phoneNumber,
            },
            auth: 'N',
            successUrl: config.successUrl,
            failureUrl: config.failureUrl,
          },
          {
            headers: { 'X-API-KEY': config.apiKey },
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

      if (
        providerStatus !== undefined &&
        providerStatus >= 400 &&
        providerStatus < 500 &&
        providerStatus !== 408 &&
        providerStatus !== 409
      ) {
        await this.payments.markInitiationFailed(
          payment._id,
          `EdfaPay rejected checkout initialization with HTTP ${providerStatus}`,
        );
        throw new BadGatewayException({
          message: 'EdfaPay rejected checkout initialization',
          paymentId: payment._id,
        });
      }

      await this.payments.markInitiationUncertain(
        payment._id,
        'EdfaPay checkout response was not received; awaiting provider notification',
      );
      throw new BadGatewayException({
        message:
          'EdfaPay checkout outcome is unknown; check the payment status',
        paymentId: payment._id,
      });
    }

    const redirectUrl = response?.data?.redirectUrl;
    if (
      response?.code !== 200 ||
      typeof redirectUrl !== 'string' ||
      !this.isEdfaPayCheckoutUrl(redirectUrl)
    ) {
      if (response?.code !== 200) {
        await this.payments.markInitiationFailed(
          payment._id,
          'EdfaPay rejected checkout initialization',
        );
      } else {
        await this.payments.markInitiationUncertain(
          payment._id,
          'EdfaPay checkout response was invalid; awaiting provider notification',
        );
      }
      this.logger.error(
        `EdfaPay returned an invalid checkout response for order ${payment.orderId}`,
      );
      throw new BadGatewayException({
        message: 'Unable to confirm EdfaPay checkout initialization',
        paymentId: payment._id,
      });
    }

    const pending = await this.payments.markPending(payment._id, redirectUrl);
    const current =
      pending ??
      (await this.payments.attachRedirectUrl(payment._id, redirectUrl)) ??
      (await this.payments.findOwnedById(payment._id, ownerId));
    if (!current) throw new NotFoundException('Payment order not found');
    return this.toCheckoutResponse(current);
  }

  async getPayment(ownerId: string, id: string) {
    const payment = await this.payments.findOwnedById(id, ownerId);
    if (!payment) throw new NotFoundException('Payment order not found');
    return this.toCheckoutResponse(payment);
  }

  async handleWebhook(rawBody: Buffer, signature: string | undefined) {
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

    let event: EdfaPayWebhook;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as EdfaPayWebhook;
    } catch {
      throw new BadRequestException('Invalid EdfaPay webhook payload');
    }
    this.validateWebhook(event);

    const payment = await this.payments.findByOrderId(event.orderId);
    if (!payment) throw new NotFoundException('Payment order not found');
    if (amountToHalalas(event.amount) !== payment.amountHalalas) {
      throw new BadRequestException('EdfaPay payment amount does not match');
    }
    if (String(event.currencyCode) !== '682') {
      throw new BadRequestException('EdfaPay payment currency does not match');
    }

    const status = event.status.toUpperCase();
    if (status === 'APPROVED' || status === 'SUCCESS') {
      await this.creditWallet(payment, event);
      return { status: 'processed' };
    }
    if (
      ['DECLINED', 'FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(
        status,
      )
    ) {
      await this.payments.markFailed(
        payment._id,
        event.status,
        event.transactionId,
      );
      return { status: 'processed' };
    }
    if (['PENDING', 'REDIRECT'].includes(status)) {
      await this.payments.updateIntermediate(
        payment._id,
        event.status,
        event.transactionId,
      );
      return { status: 'processed' };
    }
    throw new BadRequestException('Unsupported EdfaPay payment status');
  }

  private async creditWallet(
    payment: CiroFuelPaymentDocument,
    event: EdfaPayWebhook,
  ): Promise<void> {
    const fundingAccountId =
      await this.wallet.getSystemAccount('card_settlement');
    await this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findByOrderId(
        payment.orderId,
        session,
      );
      if (!current) throw new NotFoundException('Payment order not found');
      if (current.status === CiroFuelPaymentStatus.COMPLETED) return;
      if (current.status === CiroFuelPaymentStatus.FAILED) {
        throw new ConflictException('Payment order has already failed');
      }

      const userWallet = await this.wallet.getOrCreateUserWallet(
        current.owner,
        session,
      );
      await this.wallet.transfer(
        {
          type: EntryType.TOP_UP,
          fromAccountId: fundingAccountId,
          toAccountId: userWallet._id,
          amountHalalas: current.amountHalalas,
          idempotencyKey: `edfapay-top-up:${current._id}`,
          initiator: { kind: 'system' },
        },
        session,
      );
      const completed = await this.payments.markCompleted(
        current._id,
        event.status,
        event.transactionId,
        session,
      );
      if (!completed) {
        throw new ConflictException('Payment state changed during settlement');
      }
    });
  }

  private getGatewayConfig() {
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

  private isEdfaPayCheckoutUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        (url.hostname === 'edfapay.com' ||
          url.hostname.endsWith('.edfapay.com'))
      );
    } catch {
      return false;
    }
  }

  private validateWebhook(event: EdfaPayWebhook): void {
    if (
      !event ||
      typeof event.orderId !== 'string' ||
      !event.orderId ||
      typeof event.transactionId !== 'string' ||
      !event.transactionId ||
      typeof event.status !== 'string' ||
      typeof event.type !== 'string' ||
      event.type.toLowerCase() !== 'purchase'
    ) {
      throw new BadRequestException('Invalid EdfaPay webhook payload');
    }
  }

  private toCheckoutResponse(payment: CiroFuelPaymentDocument) {
    return {
      paymentId: payment._id,
      orderId: payment.orderId,
      amountHalalas: payment.amountHalalas,
      currency: 'SAR',
      status: payment.status,
      redirectUrl: payment.redirectUrl,
      providerTransactionId: payment.providerTransactionId,
      providerStatus: payment.providerStatus,
    };
  }
}
