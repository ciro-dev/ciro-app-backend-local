import { Inject, Injectable, Logger } from '@nestjs/common';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { isOpenPaymentStatus } from './enums/payment-status.enum';
import { PaymentProviderSelector } from './payment-provider';
import {
  PAYMENTS_CONFIG,
  PAYMENTS_SWEEP_BATCH,
  recheckDelayMs,
  STUCK_ALERT_LISTED,
} from './payments.config';
import type { PaymentsConfig } from './payments.config';
import { PaymentsRepository } from './payments.repository';
import { paymentAlertDetails, PaymentsService } from './payments.service';
import type { PaymentDocument } from './schemas/payment.schema';

export interface PaymentsSweepReport {
  /** Payments looked at, and how many of those looks failed. */
  checked: number;
  failedChecks: number;
  /** Payments reported as stuck in this run. */
  stuck: number;
  /** Abandoned payments marked failed in this run. */
  expired: number;
}

function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/**
 * The recovery job (Payment task 3). Each run:
 * 1. credits again any payment the provider reported paid but that could
 *    not be credited, and asks the provider about payments with no result;
 * 2. reports payments still open after the stuck limit, once each;
 * 3. fails abandoned payments with no word of money after the expiry limit.
 * A paid payment is never failed here, and a late "paid" still goes to
 * review.
 */
@Injectable()
export class PaymentsSweepService {
  private readonly logger = new Logger(PaymentsSweepService.name);

  constructor(
    private readonly repository: PaymentsRepository,
    private readonly payments: PaymentsService,
    private readonly providers: PaymentProviderSelector,
    private readonly alerts: OpsAlertService,
    @Inject(PAYMENTS_CONFIG) private readonly config: PaymentsConfig,
  ) {}

  async sweep(now = new Date()): Promise<PaymentsSweepReport> {
    const report: PaymentsSweepReport = {
      checked: 0,
      failedChecks: 0,
      stuck: 0,
      expired: 0,
    };

    const due = await this.repository.findDue(
      now,
      new Date(now.getTime() - this.config.statusCheckAfterMs),
      PAYMENTS_SWEEP_BATCH,
    );
    for (const payment of due) {
      try {
        await this.check(payment);
        report.checked++;
      } catch (error) {
        report.failedChecks++;
        this.logger.warn(
          `Recovery check of payment ${payment._id} failed: ${(error as Error).message}`,
        );
      }
      await this.reschedule(payment, now);
    }

    report.stuck = await this.reportStuck(now);
    report.expired = await this.expireAbandoned(now);

    if (
      report.checked ||
      report.failedChecks ||
      report.stuck ||
      report.expired
    ) {
      this.logger.log(
        `Payment recovery: checked ${report.checked}, failed checks ${report.failedChecks}, ` +
          `stuck ${report.stuck}, expired ${report.expired}`,
      );
    }
    return report;
  }

  private async check(payment: PaymentDocument): Promise<void> {
    if (payment.paidAt && isOpenPaymentStatus(payment.status)) {
      await this.payments.retrySettlement(payment);
      return;
    }
    const provider = this.providers.byName(payment.provider);
    if (!provider?.checkStatus) return;
    const result = await provider.checkStatus(payment);
    await this.payments.applyStatusCheck(payment, result);
  }

  /**
   * An open payment is checked again later, each time after a longer wait.
   * A closed one is not checked again until a new hint arrives.
   */
  private async reschedule(payment: PaymentDocument, now: Date): Promise<void> {
    try {
      const next = new Date(
        now.getTime() + recheckDelayMs((payment.statusChecks ?? 0) + 1),
      );
      if (!(await this.repository.scheduleNextCheck(payment._id, next))) {
        await this.repository.clearNextCheck(payment._id);
      }
    } catch (error) {
      this.logger.warn(
        `Could not schedule the next check of payment ${payment._id}: ${(error as Error).message}`,
      );
    }
  }

  private async reportStuck(now: Date): Promise<number> {
    const limit = this.config.stuckAlertAfterMs;
    // A store payment with no transaction was usually just cancelled.
    const candidates = await this.repository.findStuck(
      new Date(now.getTime() - limit),
      PAYMENTS_SWEEP_BATCH,
      this.providers.quietProviderNames(),
    );
    const stuck: PaymentDocument[] = [];
    for (const payment of candidates) {
      if (await this.repository.markStuckAlerted(payment._id, now)) {
        stuck.push(payment);
      }
    }
    if (stuck.length === 0) return 0;

    await this.alerts.alert(
      'PAYMENT_STUCK',
      `${stuck.length} payment(s) still have no result ${minutes(limit)} minutes after they started`,
      {
        count: stuck.length,
        payments: stuck.slice(0, STUCK_ALERT_LISTED).map((payment) =>
          paymentAlertDetails(payment, {
            createdAt: payment.createdAt,
            paidAt: payment.paidAt,
            lastCreditError: payment.lastCreditError,
          }),
        ),
        notListed: Math.max(0, stuck.length - STUCK_ALERT_LISTED),
      },
    );
    return stuck.length;
  }

  private async expireAbandoned(now: Date): Promise<number> {
    const limit = this.config.expireAfterMs;
    const abandoned = await this.repository.findExpirable(
      new Date(now.getTime() - limit),
      PAYMENTS_SWEEP_BATCH,
      this.providers.quietProviderNames(),
    );
    let expired = 0;
    for (const payment of abandoned) {
      if (
        await this.repository.expire(
          payment._id,
          `Expired: no result from the payment provider within ${minutes(limit)} minutes`,
        )
      ) {
        expired++;
      }
    }
    return expired;
  }
}
