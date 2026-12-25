import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import {
  WalletRefundLineKind,
  WalletRefundRequest,
  WalletRefundRequestDocument,
  WalletRefundStatus,
} from './schemas/wallet-refund-request.schema';

export interface NewWalletRefundLine {
  kind: WalletRefundLineKind;
  paymentId?: string;
  orderId?: string;
  providerTransactionId?: string;
  amountHalalas: number;
}

export interface NewWalletRefundRequest {
  id: Types.ObjectId;
  userId: string;
  amountHalalas: number;
  lines: NewWalletRefundLine[];
}

const AFTER = { returnDocument: 'after' } as const;

@Injectable()
export class WalletRefundsRepository {
  constructor(
    @InjectModel(WalletRefundRequest.name)
    private readonly model: Model<WalletRefundRequestDocument>,
  ) {}

  async create(
    input: NewWalletRefundRequest,
    session: ClientSession,
  ): Promise<WalletRefundRequestDocument> {
    const [request] = await this.model.create(
      [
        {
          _id: input.id,
          user: new Types.ObjectId(input.userId),
          amountHalalas: input.amountHalalas,
          lines: input.lines,
        },
      ],
      { session },
    );
    return request;
  }

  /** Null for an id that is not an ObjectId, so a bad id is a 404. */
  async findById(
    id: string,
    session?: ClientSession,
  ): Promise<WalletRefundRequestDocument | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    return this.model
      .findById(new Types.ObjectId(id))
      .session(session ?? null)
      .exec();
  }

  findOpen(
    userId: string,
    session?: ClientSession,
  ): Promise<WalletRefundRequestDocument | null> {
    return this.model
      .findOne({ user: new Types.ObjectId(userId), open: true })
      .session(session ?? null)
      .exec();
  }

  /** The user's newest request, whatever its status. */
  findLatest(userId: string): Promise<WalletRefundRequestDocument | null> {
    return this.model
      .findOne({ user: new Types.ObjectId(userId) })
      .sort({ createdAt: -1, _id: -1 })
      .exec();
  }

  /** The open request with a line for this top-up, if any. */
  findOpenForPayment(
    paymentId: string,
    session: ClientSession,
  ): Promise<WalletRefundRequestDocument | null> {
    return this.model
      .findOne({ 'lines.paymentId': paymentId, open: true })
      .session(session)
      .exec();
  }

  /** Oldest first, with the user's name and number for staff. */
  list(
    status: WalletRefundStatus | undefined,
    limit: number,
  ): Promise<WalletRefundRequestDocument[]> {
    return this.model
      .find(status ? { status } : {})
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit)
      .populate('user', 'name phoneNumber')
      .exec();
  }

  /** Null when staff already started it. */
  markCancelled(
    id: Types.ObjectId,
    at: Date,
    session: ClientSession,
  ): Promise<WalletRefundRequestDocument | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, status: WalletRefundStatus.PENDING },
        {
          $set: {
            status: WalletRefundStatus.CANCELLED,
            open: false,
            cancelledAt: at,
          },
        },
        { ...AFTER, session },
      )
      .exec();
  }

  /** Null when it is not `pending`. */
  async markStarted(
    id: string,
    at: Date,
  ): Promise<WalletRefundRequestDocument | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    return this.model
      .findOneAndUpdate(
        { _id: new Types.ObjectId(id), status: WalletRefundStatus.PENDING },
        { $set: { status: WalletRefundStatus.PROCESSING, startedAt: at } },
        AFTER,
      )
      .exec();
  }

  /**
   * A completed request whose user was not told yet, now marked as told.
   * Only one caller gets it.
   */
  claimNotification(
    filter: { id: Types.ObjectId } | { paymentId: string },
    at: Date,
  ): Promise<WalletRefundRequestDocument | null> {
    return this.model
      .findOneAndUpdate(
        {
          ...('id' in filter
            ? { _id: filter.id }
            : { 'lines.paymentId': filter.paymentId }),
          status: WalletRefundStatus.COMPLETED,
          notifiedAt: null,
        },
        { $set: { notifiedAt: at } },
        AFTER,
      )
      .exec();
  }
}
