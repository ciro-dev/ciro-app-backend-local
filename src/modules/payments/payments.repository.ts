import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import { PaymentStatus } from './enums/payment-status.enum';
import {
  Payment,
  PaymentDocument,
  PaymentPlatform,
} from './schemas/payment.schema';

export interface NewPayment {
  id: string;
  userId: string;
  purpose: string;
  referenceId?: string;
  amountHalalas: number;
  provider: string;
  platform?: PaymentPlatform;
  idempotencyKey: string;
  orderId: string;
  payerEmail?: string;
}

const OPEN_STATUSES = [PaymentStatus.INITIATING, PaymentStatus.PENDING];

/** Hints beyond this many are dropped, oldest first. */
const MAX_GATEWAY_ID_HINTS = 5;

@Injectable()
export class PaymentsRepository {
  constructor(
    @InjectModel(Payment.name)
    private readonly model: Model<PaymentDocument>,
  ) {}

  /**
   * Creates the payment. A repeated idempotency key returns the user's
   * earlier payment instead, with `created: false`.
   */
  async create(
    input: NewPayment,
  ): Promise<{ payment: PaymentDocument; created: boolean }> {
    try {
      const [payment] = await this.model.create([
        {
          _id: input.id,
          user: input.userId,
          purpose: input.purpose,
          referenceId: input.referenceId,
          amountHalalas: input.amountHalalas,
          provider: input.provider,
          platform: input.platform,
          idempotencyKey: input.idempotencyKey,
          orderId: input.orderId,
          payerEmail: input.payerEmail,
          status: PaymentStatus.INITIATING,
        },
      ]);
      return { payment, created: true };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const payment = await this.model
        .findOne({ user: input.userId, idempotencyKey: input.idempotencyKey })
        .exec();
      if (!payment) throw error;
      return { payment, created: false };
    }
  }

  findForUser(
    id: string,
    userId: string,
    purpose?: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne(
        purpose === undefined
          ? { _id: id, user: userId }
          : { _id: id, user: userId, purpose },
      )
      .exec();
  }

  findByOrderId(
    orderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOne({ orderId })
      .session(session ?? null)
      .exec();
  }

  markPending(
    id: string,
    redirectUrl: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.PENDING, redirectUrl } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  /** Adds the checkout page when a webhook changed the status first. */
  attachRedirectUrl(
    id: string,
    redirectUrl: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, redirectUrl: { $exists: false } },
        { $set: { redirectUrl } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  /** The provider refused to start the payment. No money can arrive. */
  async markInitiationFailed(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.FAILED, failureReason: reason } },
      )
      .exec();
  }

  /** The provider's answer is unknown. A webhook may still bring the money. */
  async markInitiationUncertain(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: PaymentStatus.INITIATING },
        { $set: { status: PaymentStatus.PENDING, failureReason: reason } },
      )
      .exec();
  }

  updateIntermediate(
    id: string,
    providerStatus: string,
    providerTransactionId: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_STATUSES } },
        { $set: { providerStatus, providerTransactionId } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  markFailed(
    id: string,
    providerStatus: string,
    providerTransactionId: string,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_STATUSES } },
        {
          $set: {
            status: PaymentStatus.FAILED,
            providerStatus,
            providerTransactionId,
          },
        },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  markCompleted(
    id: string,
    providerStatus: string,
    providerTransactionId: string,
    session: ClientSession,
  ): Promise<PaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: OPEN_STATUSES } },
        {
          $set: {
            status: PaymentStatus.COMPLETED,
            providerStatus,
            providerTransactionId,
            completedAt: new Date(),
          },
        },
        { returnDocument: 'after', runValidators: true, session },
      )
      .exec();
  }

  /**
   * Keeps an EdfaPay payment id that a callback named but that could not be
   * verified, for the status request.
   */
  async addGatewayIdHint(id: string, gatewayId: string): Promise<void> {
    await this.model
      .updateOne(
        {
          _id: id,
          status: { $in: OPEN_STATUSES },
          gatewayIdHints: { $ne: gatewayId },
        },
        {
          $push: {
            gatewayIdHints: {
              $each: [gatewayId],
              $slice: -MAX_GATEWAY_ID_HINTS,
            },
          },
        },
      )
      .exec();
  }
}
