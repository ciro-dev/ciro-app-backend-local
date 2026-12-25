import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { ClientSession } from 'mongoose';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { UsersRepository } from '../users/users.repository';
import { WalletService } from '../wallet/wallet.service';
import { deletedAccountRefusal } from './deleted-account';
import {
  isOpenPaymentStatus,
  OPEN_PAYMENT_STATUSES,
  PaymentStatus,
} from './enums/payment-status.enum';
import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import {
  PaymentProviderSelector,
  PaymentStatusCheck,
  StartPaymentInput,
} from './payment-provider';
import { PAYMENTS_CONFIG } from './payments.config';
import type { PaymentsConfig } from './payments.config';
import { PaymentsRepository } from './payments.repository';
import { EdfaPayProvider } from './providers/edfapay.provider';
import { PaymentDocument, PaymentReviewReason } from './schemas/payment.schema';

/**
 * What the app does next: open the provider's page, buy the product in the
 * store's own sheet with the user's account token, or nothing.
 */
export type PaymentNextStep =
  | { kind: 'redirect'; url: string }
  | { kind: 'store'; storeProductId: string; accountToken: string }
  | { kind: 'none' };

/** A payment's status as the app sees it. */
export type AppPaymentStatus = 'pending' | 'completed' | 'failed';

/**
 * A payment in review may still be credited, so the app keeps waiting. A
 * refunded one shows as failed.
 */
export function appStatusOf(status: PaymentStatus): AppPaymentStatus {
  switch (status) {
    case PaymentStatus.COMPLETED:
      return 'completed';
    case PaymentStatus.FAILED:
    case PaymentStatus.REFUNDED:
      return 'failed';
    default:
      return 'pending';
  }
}

/** The app's next step for a payment, from what is saved on it. */
function nextStepOf(payment: PaymentDocument): PaymentNextStep {
  if (payment.status !== PaymentStatus.PENDING) return { kind: 'none' };
  if (payment.redirectUrl)
    return { kind: 'redirect', url: payment.redirectUrl };
  // Once the store's transaction is here, buying again would pay twice.
  if (
    payment.storeProductId &&
    payment.storeAccountToken &&
    !payment.providerTransactionId
  ) {
    return {
      kind: 'store',
      storeProductId: payment.storeProductId,
      accountToken: payment.storeAccountToken,
    };
  }
  return { kind: 'none' };
}

export interface StartPaymentResult {
  paymentId: string;
  status: PaymentStatus;
  next: PaymentNextStep;
  /** The record, for a caller that answers with more of its fields. */
  payment: PaymentDocument;
}

/** A provider's word that the money arrived, or that it did not. */
interface ProviderSignal {
  providerStatus: string;
  providerTransactionId?: string;
}

/** A provider's paid answer, with what it says was paid. */
interface PaidReport extends ProviderSignal {
  /** Null when the provider's amount could not be read. */
  amountHalalas: number | null;
  currency: string;
}

/**
 * The payment changed while it was being settled. Thrown inside the
 * transaction, so nothing it did is kept; settling looks again.
 */
class PaymentStateChangedError extends ConflictException {
  constructor() {
    super('Payment state changed during settlement');
  }
}

/** Times settling looks again after the payment changed underneath it. */
const SETTLE_TRIES = 3;

/** What an operations alert says about a payment. No email, no card data. */
export function paymentAlertDetails(
  payment: PaymentDocument,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    paymentId: payment._id,
    orderId: payment.orderId,
    purpose: payment.purpose,
    provider: payment.provider,
    amountHalalas: payment.amountHalalas,
    status: payment.status,
    ...extra,
  };
}

function describeError(error: unknown): string {
  const text =
    error instanceof PaymentHandlerRefusal
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? `${error.name}: ${error.message}`
        : 'Unknown error';
  return text.replace(/[\r\n]+/g, ' ').slice(0, 300);
}

/**
 * Every payment goes through here. A service starts one with `start`. When
 * the money arrives, the purpose's handler runs in the same transaction that
 * marks the payment completed. Money the provider reported is never dropped:
 * a payment that cannot settle is kept for the recovery job, or for a person.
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
    private readonly alerts: OpsAlertService,
    @Inject(PAYMENTS_CONFIG) private readonly config: PaymentsConfig,
    // Optional for test setups built by hand: without it no user counts as
    // deleted. PaymentsModule gets it from UsersModule.
    @Optional() private readonly users?: UsersRepository,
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
      storeProductId: prepared.store?.productId,
      storeAccountToken: prepared.store?.accountToken,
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
      case 'store':
        return this.toResult(
          await this.recordStorePending(payment, input.userId),
        );
      case 'paid':
        return this.toResult(await this.settlePaid(payment.orderId, outcome));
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

  /**
   * The user's payment started with `idempotencyKey`, answered as a repeat
   * of `start` answers it. Null when there is none. A service calls it
   * before its own checks, so a repeated request gets the first payment
   * even when the price changed in between.
   */
  async resume(
    userId: string,
    idempotencyKey: string,
  ): Promise<StartPaymentResult | null> {
    const payment = await this.payments.findByIdempotencyKey(
      userId,
      idempotencyKey,
    );
    if (!payment) return null;
    if (payment.redirectUrl || payment.status !== PaymentStatus.INITIATING) {
      return this.toResult(payment);
    }
    throw new ConflictException(
      'Checkout initialization is already in progress for this idempotency key',
    );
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

  /** The user's completed payments of one purpose, newest first. */
  completedPayments(
    userId: string,
    purpose: string,
    session?: ClientSession,
  ): Promise<PaymentDocument[]> {
    return this.payments.findCompletedForUser(userId, purpose, session);
  }

  /**
   * Whether the user has money a provider reported that is neither credited
   * nor refunded. An abandoned checkout does not count.
   */
  hasUnsettledMoney(userId: string): Promise<boolean> {
    return this.payments.hasUnsettledMoney(userId);
  }

  /**
   * Account deletion: forgets the emails given to EdfaPay. A later card
   * callback cannot be verified without one, so the recovery job asks
   * EdfaPay for the status instead.
   */
  forgetPayer(userId: string): Promise<void> {
    return this.payments.clearPayerEmails(userId);
  }

  /**
   * A callback from EdfaPay. A verified one is acted on. One that cannot be
   * verified only names an EdfaPay payment id, which the next status check
   * confirms or not: no money moves on an unverified callback.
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
    if (!check.verified) return this.queueHint(payment, check.gatewayPaymentId);

    const { event } = check;
    switch (event.outcome) {
      case 'paid':
        await this.applyPaid(payment, event);
        break;
      case 'failed':
        await this.applyFailed(payment, event);
        break;
      case 'pending':
        await this.payments.updateIntermediate(
          payment._id,
          event.providerStatus,
          event.providerTransactionId,
        );
        break;
      case 'refund':
        await this.alerts.alert(
          'PAYMENT_REFUND_NOTICE',
          'EdfaPay reports a refund. Record it with POST /admin/payments/:id/refunds.',
          paymentAlertDetails(payment, {
            providerStatus: event.providerStatus,
          }),
        );
        break;
      default:
        return this.queueHint(payment, event.providerTransactionId);
    }
    return { status: 'processed' };
  }

  /** Acts on what a provider's status request found. The recovery job calls it. */
  async applyStatusCheck(
    payment: PaymentDocument,
    result: PaymentStatusCheck,
  ): Promise<void> {
    switch (result.outcome) {
      case 'paid':
        await this.applyPaid(payment, result);
        return;
      case 'failed':
        await this.applyFailed(payment, result);
        return;
      case 'pending':
        await this.payments.updateIntermediate(
          payment._id,
          result.providerStatus,
          result.providerTransactionId,
        );
        return;
      default:
        return;
    }
  }

  /**
   * Credits a payment whose money the provider already reported: after
   * crediting failed, from the recovery job, or once a store's transaction
   * is saved on it. No amount is compared: a store charges its own price.
   */
  retrySettlement(payment: PaymentDocument): Promise<PaymentDocument> {
    return this.settlePaid(payment.orderId, {
      providerStatus: payment.providerStatus ?? 'paid',
      providerTransactionId: payment.providerTransactionId,
    });
  }

  private async queueHint(
    payment: PaymentDocument,
    gatewayPaymentId: string | undefined,
  ): Promise<{ status: 'queued' }> {
    if (!gatewayPaymentId) {
      throw new BadRequestException(
        'EdfaPay callback could not be verified and names no payment id',
      );
    }
    await this.payments.addGatewayIdHint(
      payment._id,
      gatewayPaymentId,
      new Date(),
    );
    this.logger.warn(
      `EdfaPay callback for order ${payment.orderId} could not be acted on; the next status check confirms it`,
    );
    return { status: 'queued' };
  }

  /** The provider says the money arrived. The amount and currency must match. */
  private async applyPaid(
    payment: PaymentDocument,
    paid: PaidReport,
  ): Promise<PaymentDocument> {
    if (
      paid.amountHalalas !== payment.amountHalalas ||
      paid.currency !== 'SAR'
    ) {
      const reported =
        paid.amountHalalas === null
          ? 'an unreadable amount'
          : `${paid.amountHalalas} halalas`;
      return this.review(
        payment,
        [...OPEN_PAYMENT_STATUSES, PaymentStatus.FAILED],
        'conflicting_status',
        `The provider reported ${reported} in ${paid.currency || 'no currency'}; the payment is ${payment.amountHalalas} halalas in SAR`,
        { ...paid, paidAt: new Date() },
      );
    }
    return this.settlePaid(payment.orderId, paid);
  }

  /**
   * Runs the handler and marks the payment completed, in one transaction.
   * A payment that already closed is returned unchanged. One that failed
   * goes to review, because the money arrived after all.
   */
  private async settlePaid(
    orderId: string,
    paid: ProviderSignal,
  ): Promise<PaymentDocument> {
    for (let attempt = 1; ; attempt++) {
      const payment = await this.payments.findByOrderId(orderId);
      if (!payment) throw new NotFoundException('Payment order not found');
      if (payment.status === PaymentStatus.FAILED) {
        return this.review(
          payment,
          [PaymentStatus.FAILED],
          'paid_after_failure',
          'The provider reported the payment paid after it was marked failed',
          { ...paid, paidAt: new Date() },
        );
      }
      if (!isOpenPaymentStatus(payment.status)) return payment;

      try {
        return await this.completePaid(payment, paid);
      } catch (error) {
        if (
          error instanceof PaymentStateChangedError &&
          attempt < SETTLE_TRIES
        ) {
          continue;
        }
        return this.creditFailed(payment, paid, error);
      }
    }
  }

  private async completePaid(
    payment: PaymentDocument,
    paid: ProviderSignal,
  ): Promise<PaymentDocument> {
    // Found before the transaction: a system account created inside one
    // would be invisible to it.
    const fundsAccountId = await this.wallet.getSystemAccount(
      this.providers.ledgerAccountOf(payment),
    );
    return this.wallet.runInTransaction(async (session) => {
      const current = await this.payments.findByOrderId(
        payment.orderId,
        session,
      );
      if (!current || !isOpenPaymentStatus(current.status)) {
        throw new PaymentStateChangedError();
      }
      if (await this.users?.isDeleted(String(current.user), session)) {
        throw deletedAccountRefusal(current);
      }
      const handler = this.handlers.get(current.purpose);
      if (!handler) {
        throw new PaymentHandlerRefusal(
          'NO_HANDLER',
          `No payment handler is registered for "${current.purpose}"`,
        );
      }
      await handler.onPaid(current, session, fundsAccountId);
      const completed = await this.payments.markCompleted(
        current._id,
        paid.providerStatus,
        paid.providerTransactionId,
        session,
      );
      if (!completed) throw new PaymentStateChangedError();
      return completed;
    });
  }

  /**
   * Crediting failed and its transaction rolled back. The failure is saved,
   * so the recovery job retries it. A refusal, or too many failures, goes to
   * review. Any other failure is thrown again, so the provider retries too.
   */
  private async creditFailed(
    payment: PaymentDocument,
    paid: ProviderSignal,
    error: unknown,
  ): Promise<PaymentDocument> {
    const message = describeError(error);
    const recorded = await this.payments.recordCreditFailure(payment._id, {
      error: message,
      providerStatus: paid.providerStatus,
      providerTransactionId: paid.providerTransactionId,
      at: new Date(),
    });
    if (!recorded) {
      // Another request closed the payment meanwhile.
      const current = await this.payments.findByOrderId(payment.orderId);
      if (current && !isOpenPaymentStatus(current.status)) return current;
    }

    const attempts =
      recorded?.creditAttempts ?? (payment.creditAttempts ?? 0) + 1;
    const refused = error instanceof PaymentHandlerRefusal;
    if (!refused && attempts < this.config.maxCreditAttempts) throw error;

    this.logger.error(
      `Payment ${payment._id} was paid but could not be credited (attempt ${attempts}): ${message}`,
    );
    return this.review(
      recorded ?? payment,
      OPEN_PAYMENT_STATUSES,
      'handler_failed',
      refused
        ? `The payment was paid, but its handler refused it: ${message}`
        : `The payment was paid, but crediting failed ${attempts} times; last error: ${message}`,
    );
  }

  /**
   * The provider says the payment failed. A payment it already reported
   * paid is never simply failed: it goes to review.
   */
  private async applyFailed(
    payment: PaymentDocument,
    failed: ProviderSignal,
  ): Promise<PaymentDocument> {
    let current: PaymentDocument | null = payment;
    for (let attempt = 1; current && attempt <= SETTLE_TRIES; attempt++) {
      if (current.status === PaymentStatus.COMPLETED) {
        await this.alerts.alert(
          'PAYMENT_FAILED_AFTER_COMPLETION',
          'The provider reported a completed payment as failed',
          paymentAlertDetails(current, {
            providerStatus: failed.providerStatus,
          }),
        );
        return current;
      }
      if (!isOpenPaymentStatus(current.status)) return current;
      if (current.paidAt) {
        return this.review(
          current,
          OPEN_PAYMENT_STATUSES,
          'conflicting_status',
          'The provider reported the payment failed after reporting it paid',
          failed,
        );
      }
      const marked = await this.payments.markFailed(
        current._id,
        failed.providerStatus,
        failed.providerTransactionId,
      );
      if (marked) return marked;
      current = await this.payments.findByOrderId(payment.orderId);
    }
    return current ?? payment;
  }

  /**
   * Moves the payment to review and raises one alert. A repeat finds it
   * already moved and raises none.
   */
  private async review(
    payment: PaymentDocument,
    fromStatuses: PaymentStatus[],
    reason: PaymentReviewReason,
    note: string,
    signal: Partial<ProviderSignal> & { paidAt?: Date } = {},
  ): Promise<PaymentDocument> {
    const reviewed = await this.payments.markNeedsReview(
      payment._id,
      fromStatuses,
      {
        reason,
        note,
        at: new Date(),
        providerStatus: signal.providerStatus,
        providerTransactionId: signal.providerTransactionId,
        paidAt: signal.paidAt,
      },
    );
    if (!reviewed) {
      return (await this.payments.findByOrderId(payment.orderId)) ?? payment;
    }
    await this.alerts.alert(
      'PAYMENT_NEEDS_REVIEW',
      note,
      paymentAlertDetails(reviewed, { reason }),
    );
    return reviewed;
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

  private async recordStorePending(
    payment: PaymentDocument,
    userId: string,
  ): Promise<PaymentDocument> {
    const current =
      (await this.payments.markStorePending(payment._id)) ??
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
      next: nextStepOf(payment),
      payment,
    };
  }
}
