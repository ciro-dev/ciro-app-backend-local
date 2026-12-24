import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { WalletService } from '../wallet/wallet.service';
import { PaymentStatus } from './enums/payment-status.enum';
import { PaymentHandler, PaymentHandlerRegistry } from './payment-handler';
import { PaymentProviderSelector, StartPaymentInput } from './payment-provider';
import { PaymentsRepository } from './payments.repository';
import { EdfaPayProvider } from './providers/edfapay.provider';
import { PaymentDocument } from './schemas/payment.schema';

/** What the app does next. */
export type PaymentNextStep =
  | { kind: 'redirect'; url: string }
  | { kind: 'none' };

export interface StartPaymentResult {
  paymentId: string;
  status: PaymentStatus;
  next: PaymentNextStep;
  /** The record, for a caller that answers with more of its fields. */
  payment: PaymentDocument;
}

interface ProviderResult {
  providerStatus: string;
  providerTransactionId: string;
}

/**
 * Every payment goes through here. A service starts one with `start`. When
 * the money arrives, the purpose's handler runs in the same transaction that
 * marks the payment completed.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly payments: PaymentsRepository,
    private readonly handlers: PaymentHandlerRegistry,
    private readonly providers: PaymentProviderSelector,
    private readonly edfaPay: EdfaPayProvider,
    private readonly wallet: WalletService,
  ) {}

  /**
   * Starts a payment. A repeated idempotency key answers with the earlier
   * payment, without asking the provider again.
   */
  async start(input: StartPaymentInput): Promise<StartPaymentResult> {
    const handler = this.handlerFor(input.purpose);
    const provider = this.providers.select(input.purpose, input.platform);
    await handler.canStart(input.userId, input.referenceId);
    const prepared = await provider.prepare({
      ...input,
      description: handler.description,
    });

    const { payment, created } = await this.payments.create({
      id: randomUUID(),
      userId: input.userId,
      purpose: input.purpose,
      referenceId: input.referenceId,
      amountHalalas: input.amountHalalas,
      provider: provider.name,
      platform: input.platform,
      idempotencyKey: input.idempotencyKey,
      orderId: randomUUID(),
      payerEmail: prepared.payerEmail,
    });
    if (payment.amountHalalas !== input.amountHalalas) {
      throw new ConflictException(
        'Idempotency key was already used with a different amount',
      );
    }
    if (
      payment.purpose !== input.purpose ||
      payment.referenceId !== input.referenceId
    ) {
      throw new ConflictException(
        'Idempotency key was already used for another payment',
      );
    }

    if (!created) {
      if (payment.redirectUrl || payment.status !== PaymentStatus.INITIATING) {
        return this.toResult(payment);
      }
      throw new ConflictException(
        'Checkout initialization is already in progress for this idempotency key',
      );
    }

    const outcome = await provider.start(payment, prepared.data);
    switch (outcome.kind) {
      case 'redirect':
        return this.toResult(
          await this.recordRedirect(payment, input.userId, outcome.url),
        );
      case 'paid':
        return this.toResult(await this.settle(payment.orderId, outcome));
      case 'rejected':
        await this.payments.markInitiationFailed(payment._id, outcome.reason);
        throw new BadGatewayException({
          message: outcome.message,
          paymentId: payment._id,
        });
      case 'unknown':
        await this.payments.markInitiationUncertain(
          payment._id,
          outcome.reason,
        );
        throw new BadGatewayException({
          message: outcome.message,
          paymentId: payment._id,
        });
    }
  }

  /** The user's own payment, of one purpose when given. 404 otherwise. */
  async findForUser(
    paymentId: string,
    userId: string,
    purpose?: string,
  ): Promise<PaymentDocument> {
    const payment = await this.payments.findForUser(paymentId, userId, purpose);
    if (!payment) throw new NotFoundException('Payment order not found');
    return payment;
  }

  /**
   * A callback from EdfaPay. A verified one is acted on; a paid one must
   * match the payment's amount and currency. One that cannot be verified
   * only names an EdfaPay payment id, which is kept: no money moves on an
   * unverified callback.
   */
  async handleEdfaPayCallback(
    fields: Record<string, unknown>,
  ): Promise<{ status: 'processed' | 'queued' }> {
    const orderId = this.edfaPay.callbackOrderId(fields);
    const payment = await this.payments.findByOrderId(orderId);
    if (!payment || payment.provider !== this.edfaPay.name) {
      throw new NotFoundException('Payment order not found');
    }

    const check = this.edfaPay.verifyCallback(fields, payment);
    if (!check.verified) return this.keepHint(payment, check.gatewayPaymentId);

    const { event } = check;
    switch (event.outcome) {
      case 'paid':
        if (event.amountHalalas !== payment.amountHalalas) {
          throw new BadRequestException(
            'EdfaPay payment amount does not match',
          );
        }
        if (event.currency !== 'SAR') {
          throw new BadRequestException(
            'EdfaPay payment currency does not match',
          );
        }
        await this.settle(payment.orderId, event);
        break;
      case 'failed':
        await this.payments.markFailed(
          payment._id,
          event.providerStatus,
          event.providerTransactionId,
        );
        break;
      case 'pending':
        await this.payments.updateIntermediate(
          payment._id,
          event.providerStatus,
          event.providerTransactionId,
        );
        break;
      case 'refund':
        this.logger.warn(
          `EdfaPay reports a refund for order ${payment.orderId}; refunds are not recorded yet`,
        );
        break;
      default:
        return this.keepHint(payment, event.providerTransactionId);
    }
    return { status: 'processed' };
  }

  private async keepHint(
    payment: PaymentDocument,
    gatewayPaymentId: string | undefined,
  ): Promise<{ status: 'queued' }> {
    if (!gatewayPaymentId) {
      throw new BadRequestException(
        'EdfaPay callback could not be verified and names no payment id',
      );
    }
    await this.payments.addGatewayIdHint(payment._id, gatewayPaymentId);
    this.logger.warn(
      `EdfaPay callback for order ${payment.orderId} could not be acted on; its payment id is kept for a status request`,
    );
    return { status: 'queued' };
  }

  /**
   * Runs the handler and marks the payment completed, in one transaction.
   * A payment that is already completed is returned unchanged.
   */
  private settle(
    orderId: string,
    result: ProviderResult,
  ): Promise<PaymentDocument> {
    return this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findByOrderId(orderId, session);
      if (!current) throw new NotFoundException('Payment order not found');
      if (current.status === PaymentStatus.COMPLETED) return current;
      if (current.status === PaymentStatus.FAILED) {
        throw new ConflictException('Payment order has already failed');
      }

      await this.handlerFor(current.purpose).onPaid(current, session);
      const completed = await this.payments.markCompleted(
        current._id,
        result.providerStatus,
        result.providerTransactionId,
        session,
      );
      if (!completed) {
        throw new ConflictException('Payment state changed during settlement');
      }
      return completed;
    });
  }

  private async recordRedirect(
    payment: PaymentDocument,
    userId: string,
    url: string,
  ): Promise<PaymentDocument> {
    const current =
      (await this.payments.markPending(payment._id, url)) ??
      // A webhook changed the status first: keep it and add the page.
      (await this.payments.attachRedirectUrl(payment._id, url)) ??
      (await this.payments.findForUser(payment._id, userId));
    if (!current) throw new NotFoundException('Payment order not found');
    return current;
  }

  private handlerFor(purpose: string): PaymentHandler {
    const handler = this.handlers.get(purpose);
    if (!handler) {
      throw new Error(`No payment handler is registered for "${purpose}"`);
    }
    return handler;
  }

  private toResult(payment: PaymentDocument): StartPaymentResult {
    return {
      paymentId: payment._id,
      status: payment.status,
      next:
        payment.status === PaymentStatus.PENDING && payment.redirectUrl
          ? { kind: 'redirect', url: payment.redirectUrl }
          : { kind: 'none' },
      payment,
    };
  }
}
