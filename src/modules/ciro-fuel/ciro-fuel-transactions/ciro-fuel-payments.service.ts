import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { toIdString } from '../mapper.utils';
import { CiroFuelTransactionsRepository } from './ciro-fuel-transactions.repository';
import {
  CiroFuelPaymentWalletService,
  FuelPaymentHold,
  FuelPaymentRejectedException,
} from './ciro-fuel-payment-wallet.service';
import { CIRO_FUEL_TRANSFER_PROVIDER } from './payment-transfer.provider';
import type {
  CiroFuelTransferProvider,
  CiroFuelTransferResult,
} from './payment-transfer.provider';
import { CIRO_FUEL_PAYMENT_CONFIG } from './ciro-fuel-payment.constants';
import type { CiroFuelPaymentConfig } from './ciro-fuel-payment.constants';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';
import { FuelNotificationsService } from './fuel-notifications.service';

@Injectable()
export class CiroFuelPaymentsService {
  private readonly logger = new Logger(CiroFuelPaymentsService.name);

  constructor(
    private readonly ciroFuelTransactionsRepository: CiroFuelTransactionsRepository,
    private readonly paymentWallet: CiroFuelPaymentWalletService,
    @Inject(CIRO_FUEL_TRANSFER_PROVIDER)
    private readonly transferProvider: CiroFuelTransferProvider,
    private readonly notifications: FuelNotificationsService,
    @Inject(CIRO_FUEL_PAYMENT_CONFIG)
    private readonly config: CiroFuelPaymentConfig,
  ) {}

  /**
   * Claims an eligible transaction, holds the owner's funds, transfers, then
   * settles. Every state change is fenced on the claimed attempt, so a worker
   * whose lease was taken over cannot overwrite the new owner. Failures are
   * either terminal (FAILED with a reason) or returned to pending for retry.
   */
  async processPendingTransaction(transactionId: string): Promise<void> {
    const transaction =
      await this.ciroFuelTransactionsRepository.claimForPayment(
        transactionId,
        new Date(Date.now() - this.config.processingLeaseMs),
      );
    // Duplicate jobs are expected; only an eligible transaction is processed.
    if (!transaction) return;

    const attempt = transaction.paymentAttempt;
    const amountHalalas = transaction.amountHalalas;
    // The wallet is charged to the car owner, who can differ from the driver.
    const ownerId = toIdString(transaction.owner);

    if (!Number.isSafeInteger(amountHalalas) || amountHalalas <= 0) {
      await this.fail(
        transactionId,
        attempt,
        PaymentFailureReason.INVALID_AMOUNT,
      );
      return;
    }

    // No provider can pay the station (production with only the mock), so
    // refuse before the wallet is charged. A hold left by an attempt made
    // before this check existed is released.
    if (!this.transferProvider.available) {
      await this.withReturnOnError(transactionId, attempt, () =>
        this.paymentWallet.releaseActiveHold(
          ownerId,
          transactionId,
          amountHalalas,
          attempt,
        ),
      );
      await this.fail(
        transactionId,
        attempt,
        PaymentFailureReason.TRANSFER_UNAVAILABLE,
      );
      return;
    }

    // Past the cap, give up, unless the station was already paid: then the
    // payment must still settle.
    if (
      !transaction.transferSucceededAt &&
      attempt > this.config.maxPaymentAttempts
    ) {
      await this.withReturnOnError(transactionId, attempt, () =>
        this.paymentWallet.releaseActiveHold(
          ownerId,
          transactionId,
          amountHalalas,
          attempt,
        ),
      );
      await this.fail(
        transactionId,
        attempt,
        PaymentFailureReason.MAX_ATTEMPTS,
      );
      return;
    }

    let hold: FuelPaymentHold;
    try {
      hold = await this.paymentWallet.reservePayment(
        ownerId,
        transactionId,
        amountHalalas,
        attempt,
      );
    } catch (error) {
      // No hold was created, so failing leaves nothing behind.
      if (error instanceof FuelPaymentRejectedException) {
        await this.fail(transactionId, attempt, error.reason);
        return;
      }
      // Let BullMQ retry unexpected failures after making the transaction claimable.
      await this.ciroFuelTransactionsRepository.returnPaymentToPending(
        transactionId,
        attempt,
      );
      throw error;
    }

    // A recorded success lets retries go straight to settlement without
    // repeating the external transfer.
    if (!transaction.transferSucceededAt) {
      let transfer: CiroFuelTransferResult;
      try {
        transfer = await this.transferProvider.transfer({
          ownerId,
          stationId: toIdString(transaction.station),
          amountMinor: amountHalalas,
          currency: 'SAR',
          idempotencyKey: transactionId,
        });
      } catch (error) {
        try {
          await this.paymentWallet.releasePayment(
            ownerId,
            transactionId,
            amountHalalas,
            hold.attempt,
          );
        } finally {
          await this.ciroFuelTransactionsRepository.returnPaymentToPending(
            transactionId,
            attempt,
          );
        }
        throw error;
      }

      // Recorded before settlement, so a later attempt skips the transfer.
      const marked =
        await this.ciroFuelTransactionsRepository.markTransferSucceeded(
          transactionId,
          attempt,
          transfer.providerReference,
        );
      if (!marked) {
        // Another worker took over the claim. Its attempt reuses this hold
        // and repeats the transfer under the same idempotency key.
        throw new ConflictException(
          'Lost the payment claim while recording transfer success',
        );
      }
    }

    // Returned to pending on failure, so recovery does not wait for the lease.
    await this.withReturnOnError(transactionId, attempt, async () => {
      await this.paymentWallet.settlePayment(
        ownerId,
        transactionId,
        amountHalalas,
        hold.attempt,
      );
      await this.markCompleted(transactionId, attempt);
    });
  }

  private async withReturnOnError<T>(
    transactionId: string,
    attempt: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      await this.ciroFuelTransactionsRepository.returnPaymentToPending(
        transactionId,
        attempt,
      );
      throw error;
    }
  }

  private async fail(
    transactionId: string,
    attempt: number,
    reason: PaymentFailureReason,
  ): Promise<void> {
    const failed = await this.ciroFuelTransactionsRepository.markPaymentFailed(
      transactionId,
      attempt,
      reason,
    );
    // B-11: tell the owner and driver; insufficient balance carries a wallet hint.
    if (failed) await this.notifications.paymentFailed(failed);
    const log =
      reason === PaymentFailureReason.INSUFFICIENT_BALANCE ? 'warn' : 'error';
    this.logger[log](
      `Fuel transaction ${transactionId} failed on attempt ${attempt}: ${reason}`,
    );
  }

  private async markCompleted(
    transactionId: string,
    attempt: number,
  ): Promise<void> {
    const completed =
      await this.ciroFuelTransactionsRepository.markPaymentCompleted(
        transactionId,
        attempt,
      );
    if (!completed) {
      throw new ConflictException(
        'Lost the payment claim while recording payment completion',
      );
    }
    await this.notifications.paymentCompleted(completed);
  }
}
