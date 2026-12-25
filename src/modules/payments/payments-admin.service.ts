import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { UsersRepository } from '../users/users.repository';
import { WalletService } from '../wallet/wallet.service';
import { deletedAccountRefusal } from './deleted-account';
import {
  NOT_CREDITED_STATUSES,
  PaymentStatus,
} from './enums/payment-status.enum';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import {
  PaymentChangedMeanwhileError,
  PaymentRefundsService,
  type RefundInput,
} from './payment-refunds.service';
import { PaymentsRepository } from './payments.repository';
import type { PaymentDocument } from './schemas/payment.schema';

/** Most payments one list answers with. */
const MAX_LIST = 200;

/** Payments an admin may complete after checking the provider. */
const COMPLETABLE_STATUSES = NOT_CREDITED_STATUSES;

/**
 * What an admin does with a payment, through /admin/payments. Refunds are
 * made by hand in the provider's dashboard and recorded here.
 */
@Injectable()
export class PaymentsAdminService {
  constructor(
    private readonly payments: PaymentsRepository,
    private readonly handlers: PaymentHandlerRegistry,
    private readonly wallet: WalletService,
    private readonly refunds: PaymentRefundsService,
    // Optional for test setups built by hand, as in PaymentsService.
    @Optional() private readonly users?: UsersRepository,
  ) {}

  list(
    status: PaymentStatus | undefined,
    limit: number,
  ): Promise<PaymentDocument[]> {
    return this.payments.listByStatus(
      status,
      Math.min(Math.max(limit, 1), MAX_LIST),
    );
  }

  /**
   * Records a refund once per provider reference. A payment that was never
   * credited is refunded in full only, and nothing is taken back. A
   * completed one takes the amount back through its handler, in the same
   * transaction.
   */
  recordRefund(
    paymentId: string,
    refund: RefundInput,
  ): Promise<PaymentDocument> {
    return this.refunds.record(paymentId, refund);
  }

  /**
   * Completes a payment after an admin checked the provider's dashboard:
   * the handler credits it and the payment completes, in one transaction.
   * If the handler fails, nothing changes.
   */
  async complete(paymentId: string, note: string): Promise<PaymentDocument> {
    const payment = await this.get(paymentId);
    if (!COMPLETABLE_STATUSES.includes(payment.status)) {
      throw new ConflictException(`The payment is already ${payment.status}`);
    }
    const handler = this.handlers.get(payment.purpose);
    if (!handler) {
      throw new ConflictException(
        `No payment handler is registered for "${payment.purpose}"`,
      );
    }
    try {
      const fundsAccountId = await this.refunds.fundsAccount(payment);
      return await this.wallet.runInTransaction(async (session) => {
        const current = await this.payments.findById(paymentId, session);
        if (!current || !COMPLETABLE_STATUSES.includes(current.status)) {
          throw new PaymentChangedMeanwhileError();
        }
        if (await this.users?.isDeleted(String(current.user), session)) {
          throw deletedAccountRefusal(current);
        }
        await handler.onPaid(current, session, fundsAccountId);
        const completed = await this.payments.completeByHand(
          current._id,
          note,
          COMPLETABLE_STATUSES,
          new Date(),
          session,
        );
        if (!completed) throw new PaymentChangedMeanwhileError();
        return completed;
      });
    } catch (error) {
      if (error instanceof PaymentHandlerRefusal) {
        throw new ConflictException({
          message: error.message,
          error: error.code,
        });
      }
      if (error instanceof HttpException) throw error;
      throw new ConflictException({
        message: `The payment could not be credited: ${(error as Error).message}`,
        error: 'HANDLER_FAILED',
      });
    }
  }

  private async get(paymentId: string): Promise<PaymentDocument> {
    const payment = await this.payments.findById(paymentId);
    if (!payment) throw new NotFoundException('Payment not found');
    return payment;
  }
}
