import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID, type UUID } from 'crypto';
import { Model, Types, UpdateQuery } from 'mongoose';
import { CreateCiroFuelTransactionDto } from './dto/create-ciro-fuel-transaction.dto';
import {
  CiroFuelTransaction,
  CiroFuelTransactionDocument,
  CiroFuelTransactionLean,
} from './schemas/ciro-fuel-transaction.schema';
import { TransactionStatus } from './enum/transaction-status.enum';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';
import { CursorQuery, Page, paginate } from '../common/pagination';
import {
  PaymentVerification,
  PaymentVerificationDocument,
} from '../payment-verifications/schemas/payment-verification.schema';
import { ACTIVE_PAYMENT_VERIFICATION_STATUSES } from '../payment-verifications/consts/payment-verification.constants';
import { PaymentVerificationStatus } from '../payment-verifications/enum/payment-verification-status.enum';

/** An accepted verification as the outbox sweep reads it. */
export type AcceptedVerification = PaymentVerification & {
  _id: Types.ObjectId;
};

/**
 * Pending work, or a PROCESSING claim whose lease expired (or that never
 * recorded its start). Shared by the claim and the recovery sweep.
 */
function claimableFilter(staleBefore: Date) {
  return {
    $or: [
      { status: TransactionStatus.PENDING },
      {
        status: TransactionStatus.PROCESSING,
        paymentProcessingStartedAt: { $lt: staleBefore },
      },
      {
        status: TransactionStatus.PROCESSING,
        paymentProcessingStartedAt: { $exists: false },
      },
    ],
  };
}

/** Sessions the user drives, or that their car is in. */
function sessionPartyFilter(userId: string) {
  return {
    $or: [
      { driver: new Types.ObjectId(userId) },
      { carOwnerIdSnapshot: userId },
    ],
  };
}

@Injectable()
export class CiroFuelTransactionsRepository {
  constructor(
    @InjectModel(CiroFuelTransaction.name)
    private readonly ciroFuelTransactionsModel: Model<CiroFuelTransactionDocument>,
    @InjectModel(PaymentVerification.name)
    private readonly paymentVerificationsModel: Model<PaymentVerificationDocument>,
  ) {}

  /**
   * Upserts by verification ID so retrying the verification handoff reuses
   * its transaction.
   */
  async create(
    createCiroFuelTransactionDto: CreateCiroFuelTransactionDto,
  ): Promise<CiroFuelTransactionLean> {
    const { station, car, driver, owner, paymentVerification, ...rest } =
      createCiroFuelTransactionDto;
    const paymentVerificationId = new Types.ObjectId(paymentVerification);
    const transaction = await this.ciroFuelTransactionsModel
      .findOneAndUpdate(
        { paymentVerification: paymentVerificationId },
        {
          // A repeated handoff must not reset an existing transaction's status.
          $setOnInsert: {
            _id: randomUUID(),
            ...rest,
            station: new Types.ObjectId(station),
            car: new Types.ObjectId(car),
            driver: new Types.ObjectId(driver),
            owner: new Types.ObjectId(owner),
            paymentVerification: paymentVerificationId,
            status: TransactionStatus.PENDING,
          },
        },
        {
          upsert: true,
          returnDocument: 'after',
          runValidators: true,
          setDefaultsOnInsert: true,
        },
      )
      .lean<CiroFuelTransactionLean>()
      .exec();
    if (!transaction) {
      throw new Error('Fuel transaction upsert did not return a document');
    }
    return transaction;
  }

  findById(id: string): Promise<CiroFuelTransactionLean | null> {
    return this.ciroFuelTransactionsModel
      .findById(id)
      .lean<CiroFuelTransactionLean>()
      .exec();
  }

  /** B-16: the car, driver, station and session filled in. */
  findDetailById(id: string): Promise<CiroFuelTransaction | null> {
    return this.ciroFuelTransactionsModel
      .findById(id)
      .populate('car')
      .populate('driver', 'name avatarUrl ciroId')
      .populate('station', 'name address')
      .populate('paymentVerification')
      .lean<CiroFuelTransaction>()
      .exec();
  }

  findByPaymentVerification(
    paymentVerificationId: string,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.ciroFuelTransactionsModel
      .findOne({
        paymentVerification: new Types.ObjectId(paymentVerificationId),
      })
      .lean<CiroFuelTransactionLean>()
      .exec();
  }

  /** Index: `{ owner: 1, createdAt: -1, _id: -1 }`. */
  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CiroFuelTransactionLean>> {
    return this.findPage({ owner: new Types.ObjectId(ownerId) }, query);
  }

  /** Index: `{ driver: 1, createdAt: -1, _id: -1 }`. */
  findPageByDriverId(
    driverId: string,
    query: CursorQuery,
  ): Promise<Page<CiroFuelTransactionLean>> {
    return this.findPage({ driver: new Types.ObjectId(driverId) }, query);
  }

  /**
   * Atomically claims pending work or a processing transaction whose lease
   * expired, and starts a new attempt. Returns null when another worker owns
   * a fresh claim or the payment is done.
   */
  claimForPayment(
    id: string,
    staleBefore: Date,
  ): Promise<CiroFuelTransactionLean | null> {
    // Eligibility and the claim in one atomic update, so two workers cannot
    // both acquire the same fresh lease.
    return this.ciroFuelTransactionsModel
      .findOneAndUpdate(
        { _id: id as UUID, ...claimableFilter(staleBefore) },
        {
          $set: {
            status: TransactionStatus.PROCESSING,
            paymentProcessingStartedAt: new Date(),
          },
          $inc: { paymentAttempt: 1 },
        },
        { returnDocument: 'after', runValidators: true },
      )
      .lean<CiroFuelTransactionLean>()
      .exec();
  }

  markTransferSucceeded(
    id: string,
    attempt: number,
    providerReference: string,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.transition(id, attempt, {
      $set: {
        transferSucceededAt: new Date(),
        transferProviderReference: providerReference,
      },
    });
  }

  markPaymentCompleted(
    id: string,
    attempt: number,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.transition(id, attempt, {
      $set: { status: TransactionStatus.COMPLETED },
      $unset: { paymentProcessingStartedAt: 1 },
    });
  }

  markPaymentFailed(
    id: string,
    attempt: number,
    reason: PaymentFailureReason,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.transition(id, attempt, {
      $set: { status: TransactionStatus.FAILED, failureReason: reason },
      $unset: { paymentProcessingStartedAt: 1 },
    });
  }

  returnPaymentToPending(
    id: string,
    attempt: number,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.transition(id, attempt, {
      $set: { status: TransactionStatus.PENDING },
      $unset: { paymentProcessingStartedAt: 1 },
    });
  }

  /**
   * Ids of pending work and abandoned claims, for the recovery sweep. The
   * worker's claim decides ownership; this only discovers candidates.
   * Index: `{ status: 1, paymentProcessingStartedAt: 1 }`.
   */
  async findIdsNeedingPaymentProcessing(
    staleBefore: Date,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.ciroFuelTransactionsModel
      .find(claimableFilter(staleBefore), { _id: 1 })
      .limit(limit)
      .lean<{ _id: string }[]>()
      .exec();
    return rows.map(({ _id }) => String(_id));
  }

  /**
   * Accepted verifications completed between `from` and `to` that have no
   * fuel transaction: the handoff after acceptance did not finish.
   * Indexes: verifications `{ status: 1, completedAt: 1 }`, transactions
   * `{ paymentVerification: 1 }` (unique).
   */
  findAcceptedVerificationsWithoutTransaction(
    from: Date,
    to: Date,
    limit: number,
  ): Promise<AcceptedVerification[]> {
    return this.paymentVerificationsModel
      .aggregate<AcceptedVerification>([
        {
          $match: {
            status: PaymentVerificationStatus.ACCEPTED,
            completedAt: { $gte: from, $lt: to },
          },
        },
        {
          $lookup: {
            from: this.ciroFuelTransactionsModel.collection.collectionName,
            localField: '_id',
            foreignField: 'paymentVerification',
            as: 'fuelTransactions',
          },
        },
        { $match: { fuelTransactions: { $size: 0 } } },
        { $project: { fuelTransactions: 0 } },
        { $limit: limit },
      ])
      .exec();
  }

  /**
   * Whether the user has a fueling session that is open and not idle since
   * `notIdleSince`, as the driver or as the car's owner.
   */
  async hasOpenSession(userId: string, notIdleSince: Date): Promise<boolean> {
    const open = await this.paymentVerificationsModel.exists({
      ...sessionPartyFilter(userId),
      status: { $in: ACTIVE_PAYMENT_VERIFICATION_STATUSES },
      updatedAt: { $gte: notIdleSince },
    });
    return open !== null;
  }

  /**
   * Whether the user has a fuel payment that is not final, as the owner who
   * pays or as the driver: one that waits or is being paid, or a session
   * accepted since `acceptedSince` whose transaction is not created yet.
   */
  async hasOpenPayment(userId: string, acceptedSince: Date): Promise<boolean> {
    const id = new Types.ObjectId(userId);
    const open = await this.ciroFuelTransactionsModel.exists({
      $or: [{ owner: id }, { driver: id }],
      status: {
        $in: [TransactionStatus.PENDING, TransactionStatus.PROCESSING],
      },
    });
    if (open !== null) return true;

    const accepted = await this.paymentVerificationsModel
      .find(
        {
          ...sessionPartyFilter(userId),
          status: PaymentVerificationStatus.ACCEPTED,
          completedAt: { $gte: acceptedSince },
        },
        { _id: 1 },
      )
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    if (accepted.length === 0) return false;
    const created = await this.ciroFuelTransactionsModel.countDocuments({
      paymentVerification: { $in: accepted.map(({ _id }) => _id) },
    });
    return created < accepted.length;
  }

  private findPage(
    filter: Record<string, unknown>,
    query: CursorQuery,
  ): Promise<Page<CiroFuelTransactionLean>> {
    // `_id` is a UUID string here, not an ObjectId.
    return paginate<CiroFuelTransactionDocument, CiroFuelTransactionLean>(
      this.ciroFuelTransactionsModel,
      filter,
      query,
      { idType: 'string' },
    );
  }

  /**
   * Fenced update: applies only while this attempt still owns the claim, so
   * a worker whose lease was taken over cannot overwrite the new owner.
   */
  private transition(
    id: string,
    attempt: number,
    update: UpdateQuery<CiroFuelTransactionDocument>,
  ): Promise<CiroFuelTransactionLean | null> {
    return this.ciroFuelTransactionsModel
      .findOneAndUpdate(
        {
          _id: id as UUID,
          status: TransactionStatus.PROCESSING,
          paymentAttempt: attempt,
        },
        update,
        { returnDocument: 'after', runValidators: true },
      )
      .lean<CiroFuelTransactionLean>()
      .exec();
  }
}
