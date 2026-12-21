import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import {
  CiroFuelPayment,
  CiroFuelPaymentDocument,
} from './schemas/ciro-fuel-payment.schema';
import { CiroFuelPaymentStatus } from './enums/ciro-fuel-payment-status.enum';

@Injectable()
export class CiroFuelPaymentRepository {
  constructor(
    @InjectModel(CiroFuelPayment.name)
    private readonly model: Model<CiroFuelPaymentDocument>,
  ) {}

  async create(input: {
    id: string;
    owner: string;
    orderId: string;
    idempotencyKey: string;
    amountHalalas: number;
  }): Promise<{ payment: CiroFuelPaymentDocument; created: boolean }> {
    try {
      const [payment] = await this.model.create([
        {
          _id: input.id,
          owner: input.owner,
          orderId: input.orderId,
          idempotencyKey: input.idempotencyKey,
          amountHalalas: input.amountHalalas,
          status: CiroFuelPaymentStatus.INITIATING,
        },
      ]);
      return { payment, created: true };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const payment = await this.model
        .findOne({ owner: input.owner, idempotencyKey: input.idempotencyKey })
        .exec();
      if (!payment) throw error;
      return { payment, created: false };
    }
  }

  findOwnedById(
    id: string,
    ownerId: string,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model.findOne({ _id: id, owner: ownerId }).exec();
  }

  findByOrderId(
    orderId: string,
    session?: ClientSession,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOne({ orderId })
      .session(session ?? null)
      .exec();
  }

  async markPending(
    id: string,
    redirectUrl: string,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: CiroFuelPaymentStatus.INITIATING },
        {
          $set: {
            status: CiroFuelPaymentStatus.PENDING,
            redirectUrl,
          },
        },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  async attachRedirectUrl(
    id: string,
    redirectUrl: string,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, redirectUrl: { $exists: false } },
        { $set: { redirectUrl } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  async markInitiationFailed(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: CiroFuelPaymentStatus.INITIATING },
        {
          $set: {
            status: CiroFuelPaymentStatus.FAILED,
            failureReason: reason,
          },
        },
      )
      .exec();
  }

  async markInitiationUncertain(id: string, reason: string): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, status: CiroFuelPaymentStatus.INITIATING },
        {
          $set: {
            status: CiroFuelPaymentStatus.PENDING,
            failureReason: reason,
          },
        },
      )
      .exec();
  }

  updateIntermediate(
    id: string,
    status: string,
    providerTransactionId: string,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: {
            $in: [
              CiroFuelPaymentStatus.INITIATING,
              CiroFuelPaymentStatus.PENDING,
            ],
          },
        },
        { $set: { providerStatus: status, providerTransactionId } },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
  }

  markFailed(
    id: string,
    status: string,
    providerTransactionId: string,
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: {
            $in: [
              CiroFuelPaymentStatus.INITIATING,
              CiroFuelPaymentStatus.PENDING,
            ],
          },
        },
        {
          $set: {
            status: CiroFuelPaymentStatus.FAILED,
            providerStatus: status,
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
  ): Promise<CiroFuelPaymentDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: {
            $in: [
              CiroFuelPaymentStatus.INITIATING,
              CiroFuelPaymentStatus.PENDING,
            ],
          },
        },
        {
          $set: {
            status: CiroFuelPaymentStatus.COMPLETED,
            providerStatus,
            providerTransactionId,
            creditedAt: new Date(),
          },
        },
        { returnDocument: 'after', runValidators: true, session },
      )
      .exec();
  }
}
