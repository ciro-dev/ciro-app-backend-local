import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { CreateCiroFuelTransactionDto } from './dto/create-ciro-fuel-transaction.dto';
import { CiroFuelTransactionsRepository } from './ciro-fuel-transactions.repository';
import type {
  CiroFuelTransaction,
  CiroFuelTransactionLean,
} from './schemas/ciro-fuel-transaction.schema';
import type { CursorQuery, Page } from '../common/pagination';
import { FuelErrorCode, fuelException } from '../fuel-error-codes';
import { TransactionsService } from '../../transactions/transactions.service';
import { TransactionType } from '../../transactions/enum/transaction-type.enum';
import { toIdString } from '../mapper.utils';
import { toCents } from '../common/money.util';
import { CIRO_FUEL_PAYMENT_VERIFICATION_SESSION_TTL_MS } from '../payment-verifications/consts/payment-verification.constants';
import type { PaymentVerification } from '../payment-verifications/schemas/payment-verification.schema';
import {
  CIRO_FUEL_PAYMENT_CONFIG,
  CIRO_FUEL_PAYMENT_JOB,
  CIRO_FUEL_PAYMENT_QUEUE,
  CIRO_FUEL_SWEEP_BATCH,
  OUTBOX_GRACE_MS,
  OUTBOX_LOOKBACK_MS,
  paymentJobOptions,
} from './ciro-fuel-payment.constants';
import type { CiroFuelPaymentConfig } from './ciro-fuel-payment.constants';

export const FUEL_TRANSACTION_NOT_FOUND = 'Fuel transaction not found';

function transactionNotFound() {
  return fuelException(
    NotFoundException,
    FuelErrorCode.NOT_FOUND,
    FUEL_TRANSACTION_NOT_FOUND,
  );
}

@Injectable()
export class CiroFuelTransactionsService {
  private readonly logger = new Logger(CiroFuelTransactionsService.name);

  constructor(
    private readonly ciroFuelTransactionsRepository: CiroFuelTransactionsRepository,
    private readonly transactionsService: TransactionsService,
    @InjectQueue(CIRO_FUEL_PAYMENT_QUEUE) private readonly paymentQueue: Queue,
    @Inject(CIRO_FUEL_PAYMENT_CONFIG)
    private readonly config: CiroFuelPaymentConfig,
  ) {}

  /**
   * The fuel transaction for an accepted verification. Idempotent: every step
   * upserts or dedupes, so the verification flow and the recovery sweep can
   * both call it.
   */
  async createFromVerification(
    verification: PaymentVerification,
  ): Promise<void> {
    const { calculatedTotalAmount, liters, fuelType, carOwnerIdSnapshot } =
      verification;

    if (
      calculatedTotalAmount === undefined ||
      liters === undefined ||
      !fuelType ||
      !carOwnerIdSnapshot
    ) {
      throw new ConflictException(
        'Accepted payment verification is missing transaction details',
      );
    }

    await this.create({
      amountPaid: calculatedTotalAmount,
      amountHalalas: toCents(calculatedTotalAmount),
      amountRefueled: liters,
      station: toIdString(verification.station),
      car: toIdString(verification.car),
      driver: toIdString(verification.driver),
      owner: carOwnerIdSnapshot,
      paymentVerification: toIdString(verification._id),
      fuelType,
    });
  }

  /**
   * Persists the fuel and general transaction records, then queues payment for
   * background processing; the caller does not wait for payment to finish.
   */
  async create(createCiroFuelTransactionDto: CreateCiroFuelTransactionDto) {
    const newFuelTransaction = await this.ciroFuelTransactionsRepository.create(
      createCiroFuelTransactionDto,
    );

    const newTransaction = await this.transactionsService.create({
      type: TransactionType.CIRO_FUEL,
      transaction: newFuelTransaction._id,
    });

    await this.paymentQueue.add(
      CIRO_FUEL_PAYMENT_JOB,
      { transactionId: newFuelTransaction._id },
      paymentJobOptions(newFuelTransaction._id, this.config.jobAttempts),
    );

    return newTransaction;
  }

  /**
   * Recovery, run by the job scheduler once per cluster:
   * 1. accepted verifications whose transaction was never created get one;
   * 2. pending payments and expired claims are queued again (job ids dedupe,
   *    and the claim decides who works on a payment).
   */
  async sweep(): Promise<void> {
    const now = Date.now();

    const orphans =
      await this.ciroFuelTransactionsRepository.findAcceptedVerificationsWithoutTransaction(
        new Date(now - OUTBOX_LOOKBACK_MS),
        new Date(now - OUTBOX_GRACE_MS),
        CIRO_FUEL_SWEEP_BATCH,
      );
    for (const verification of orphans) {
      try {
        await this.createFromVerification(verification);
      } catch (error) {
        this.logger.error(
          `Could not create the fuel transaction of verification ${toIdString(verification._id)}: ${(error as Error).message}`,
        );
      }
    }

    const transactionIds =
      await this.ciroFuelTransactionsRepository.findIdsNeedingPaymentProcessing(
        new Date(now - this.config.processingLeaseMs),
        CIRO_FUEL_SWEEP_BATCH,
      );
    if (transactionIds.length > 0) {
      await this.paymentQueue.addBulk(
        transactionIds.map((transactionId) => ({
          name: CIRO_FUEL_PAYMENT_JOB,
          data: { transactionId },
          opts: paymentJobOptions(transactionId, this.config.jobAttempts),
        })),
      );
    }

    if (orphans.length > 0 || transactionIds.length > 0) {
      this.logger.log(
        `Payment sweep: ${orphans.length} missing transaction(s), ${transactionIds.length} payment(s) queued`,
      );
    }
  }

  async findById(id: string): Promise<CiroFuelTransactionLean> {
    const transaction = await this.ciroFuelTransactionsRepository.findById(id);

    if (!transaction) {
      throw transactionNotFound();
    }

    return transaction;
  }

  /**
   * B-16: the transaction with car, driver, station and session filled in.
   * Only the paying owner or the driver; anyone else gets 404.
   */
  async findDetailByIdFor(
    id: string,
    userId: string,
  ): Promise<CiroFuelTransaction> {
    const transaction =
      await this.ciroFuelTransactionsRepository.findDetailById(id);

    if (!transaction || !this.isParty(transaction, userId)) {
      throw transactionNotFound();
    }

    return transaction;
  }

  /** Only the paying owner or the driver; anyone else gets 404. */
  async findByIdFor(
    id: string,
    userId: string,
  ): Promise<CiroFuelTransactionLean> {
    const transaction = await this.findById(id);

    if (!this.isParty(transaction, userId)) {
      throw transactionNotFound();
    }

    return transaction;
  }

  findByPaymentVerification(
    paymentVerificationId: string,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.ciroFuelTransactionsRepository.findByPaymentVerification(
      paymentVerificationId,
    );
  }

  /** Fuel the owner paid for, newest first. */
  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CiroFuelTransactionLean>> {
    return this.ciroFuelTransactionsRepository.findPageByOwnerId(
      ownerId,
      query,
    );
  }

  /** Fuel the driver pumped, newest first. */
  findPageByDriverId(
    driverId: string,
    query: CursorQuery,
  ): Promise<Page<CiroFuelTransactionLean>> {
    return this.ciroFuelTransactionsRepository.findPageByDriverId(
      driverId,
      query,
    );
  }

  /**
   * What the user has open, as the car's owner or as its driver: a fueling
   * session in progress, or a fuel payment that is not final. An account with
   * either cannot be deleted.
   */
  async findOpenWork(
    userId: string,
  ): Promise<{ session: boolean; payment: boolean }> {
    const now = Date.now();
    const [session, payment] = await Promise.all([
      this.ciroFuelTransactionsRepository.hasOpenSession(
        userId,
        new Date(now - CIRO_FUEL_PAYMENT_VERIFICATION_SESSION_TTL_MS),
      ),
      this.ciroFuelTransactionsRepository.hasOpenPayment(
        userId,
        new Date(now - OUTBOX_LOOKBACK_MS),
      ),
    ]);
    return { session, payment };
  }

  private isParty(
    transaction: Pick<CiroFuelTransaction, 'owner' | 'driver'>,
    userId: string,
  ): boolean {
    return (
      toIdString(transaction.owner) === userId ||
      toIdString(transaction.driver) === userId
    );
  }
}
