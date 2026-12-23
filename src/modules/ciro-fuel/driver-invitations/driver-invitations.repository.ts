import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import {
  DriverInvitation,
  DriverInvitationDocument,
  DriverInvitationLean,
  LEGACY_INVITATION_INDEXES,
} from './schemas/driver-invitation.schema';
import {
  DriverInvitationBatch,
  DriverInvitationBatchDocument,
  DriverInvitationBatchLean,
} from './schemas/driver-invitation-batch.schema';
import { Car, CarDocument } from '../cars/schemas/car.schema';
import {
  OwnerDrivers,
  OwnerDriversDocument,
} from '../owner-drivers/schemas/owner-drivers.schema';
import { DriverInvitationStatus } from './enum/driver-invitation-status.enum';
import { CursorQuery, Page, paginate } from '../common/pagination';
import { runInTransaction } from '../common/run-in-transaction';

export interface DriverInvitationListFilter {
  owner?: string;
  driver?: string;
  status?: DriverInvitationStatus;
}

/** The side of an invitation a user is on. */
export type InvitationParty = 'owner' | 'driver';

function partyFilter(
  party: InvitationParty,
  userId: string,
): { owner: Types.ObjectId } | { driver: Types.ObjectId } {
  const id = new Types.ObjectId(userId);
  return party === 'owner' ? { owner: id } : { driver: id };
}

/**
 * Inserts can fail with a duplicate-key error (11000) on the
 * one-pending-invitation index; the service maps it to 409.
 */
@Injectable()
export class DriverInvitationsRepository implements OnModuleInit {
  private readonly logger = new Logger(DriverInvitationsRepository.name);

  constructor(
    @InjectModel(DriverInvitation.name)
    private readonly driverInvitationsModel: Model<DriverInvitationDocument>,
    @InjectModel(DriverInvitationBatch.name)
    private readonly batchesModel: Model<DriverInvitationBatchDocument>,
    @InjectModel(Car.name)
    private readonly carsModel: Model<CarDocument>,
    @InjectModel(OwnerDrivers.name)
    private readonly ownerDriversModel: Model<OwnerDriversDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /**
   * B-08: the old `{owner, driver, car}` unique index covers every status, so
   * it would block a re-invite after a rejection. Drop it, and the earlier
   * name of the partial index, so the schema's `one_pending_invitation`
   * can be built.
   */
  async onModuleInit(): Promise<void> {
    for (const name of LEGACY_INVITATION_INDEXES) {
      try {
        await this.driverInvitationsModel.collection.dropIndex(name);
        this.logger.log(`Dropped legacy index ${name}`);
      } catch (error) {
        const code = (error as { code?: number }).code;
        // 27 IndexNotFound, 26 NamespaceNotFound: nothing to drop.
        if (code !== 27 && code !== 26) {
          this.logger.warn(`Could not drop legacy index: ${String(error)}`);
        }
      }
    }
    try {
      await this.driverInvitationsModel.createIndexes();
    } catch (error) {
      this.logger.warn(`Could not create invitation indexes: ${String(error)}`);
    }
  }

  /** B-06: invitations sent to [driverId], with the owner and the car. */
  async findReceived(driverId: string): Promise<DriverInvitationLean[]> {
    return this.driverInvitationsModel
      .find({ driver: new Types.ObjectId(driverId) })
      .sort({ createdAt: -1, _id: -1 })
      .populate('owner', 'name avatarUrl ciroId')
      .populate('car')
      .lean<DriverInvitationLean[]>()
      .exec();
  }

  /** B-06: invitations [ownerId] sent, with the driver and the car. */
  async findSent(ownerId: string): Promise<DriverInvitationLean[]> {
    return this.driverInvitationsModel
      .find({ owner: new Types.ObjectId(ownerId) })
      .sort({ createdAt: -1, _id: -1 })
      .populate('driver', 'name avatarUrl ciroId')
      .populate('car')
      .lean<DriverInvitationLean[]>()
      .exec();
  }

  /** See `common/run-in-transaction.ts`: `fn` writes only through `session`. */
  runInTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return runInTransaction(this.connection, fn);
  }

  async createBatch(
    ownerId: string,
    carId: string,
    maxAccepted: number,
    session: ClientSession,
  ): Promise<DriverInvitationBatchDocument> {
    const [batch] = await this.batchesModel.create(
      [
        {
          owner: new Types.ObjectId(ownerId),
          car: new Types.ObjectId(carId),
          maxAccepted,
        },
      ],
      { session },
    );
    return batch;
  }

  /** One SENT invitation per driver, in `driverIds` order. */
  async createMany(
    ownerId: string,
    carId: string,
    driverIds: string[],
    batchId: Types.ObjectId | undefined,
    session: ClientSession,
  ): Promise<DriverInvitationDocument[]> {
    const owner = new Types.ObjectId(ownerId);
    const car = new Types.ObjectId(carId);

    // `create` with an array and a session inserts in order, in the transaction.
    return this.driverInvitationsModel.create(
      driverIds.map((driverId) => ({
        owner,
        car,
        driver: new Types.ObjectId(driverId),
        ...(batchId ? { batch: batchId } : {}),
      })),
      { session, ordered: true },
    );
  }

  /** The drivers among `driverIds` the owner already has a SENT invitation for. */
  async findPendingDriverIds(
    ownerId: string,
    carId: string,
    driverIds: string[],
  ): Promise<Types.ObjectId[]> {
    const rows = await this.driverInvitationsModel
      .find(
        {
          owner: new Types.ObjectId(ownerId),
          car: new Types.ObjectId(carId),
          driver: { $in: driverIds.map((id) => new Types.ObjectId(id)) },
          status: DriverInvitationStatus.SENT,
        },
        { driver: 1, _id: 0 },
      )
      .lean<{ driver: Types.ObjectId }[]>()
      .exec();
    return rows.map((row) => row.driver);
  }

  /**
   * Newest first. Indexes: `{ owner: 1, createdAt: -1, _id: -1 }` and
   * `{ driver: 1, createdAt: -1, _id: -1 }`. The admin list (no party) is a
   * collection scan bounded by the page limit.
   */
  findPage(
    filter: DriverInvitationListFilter,
    query: CursorQuery,
  ): Promise<Page<DriverInvitationLean>> {
    const mongoFilter: Record<string, unknown> = {};
    if (filter.owner) mongoFilter.owner = new Types.ObjectId(filter.owner);
    if (filter.driver) mongoFilter.driver = new Types.ObjectId(filter.driver);
    if (filter.status) mongoFilter.status = filter.status;

    return paginate<DriverInvitationDocument, DriverInvitationLean>(
      this.driverInvitationsModel,
      mongoFilter,
      query,
    );
  }

  findById(id: string): Promise<DriverInvitationLean | null> {
    return this.driverInvitationsModel
      .findById(id)
      .lean<DriverInvitationLean>()
      .exec();
  }

  delete(id: string): Promise<DriverInvitationLean | null> {
    return this.driverInvitationsModel
      .findByIdAndDelete(id)
      .lean<DriverInvitationLean>()
      .exec();
  }

  /**
   * Moves a SENT invitation that `userId` is the `party` of to `status`,
   * atomically. Null when nothing matches: the service then reads it again
   * to tell 404, 409 and 410 apart.
   */
  transition(
    id: string,
    party: InvitationParty,
    userId: string,
    status: DriverInvitationStatus,
    session?: ClientSession,
  ): Promise<DriverInvitationLean | null> {
    return this.driverInvitationsModel
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(id),
          ...partyFilter(party, userId),
          status: DriverInvitationStatus.SENT,
        },
        { $set: { status } },
        { returnDocument: 'after', session },
      )
      .lean<DriverInvitationLean>()
      .exec();
  }

  /** Deletes a SENT invitation the owner sent; null when nothing matches. */
  deletePending(
    id: string,
    ownerId: string,
  ): Promise<DriverInvitationLean | null> {
    return this.driverInvitationsModel
      .findOneAndDelete({
        _id: new Types.ObjectId(id),
        owner: new Types.ObjectId(ownerId),
        status: DriverInvitationStatus.SENT,
      })
      .lean<DriverInvitationLean>()
      .exec();
  }

  async markExpired(id: string): Promise<void> {
    await this.driverInvitationsModel.updateOne(
      { _id: new Types.ObjectId(id), status: DriverInvitationStatus.SENT },
      { $set: { status: DriverInvitationStatus.EXPIRED } },
    );
  }

  /**
   * Takes one accept slot of the batch. Null when the batch is full (or
   * gone). Concurrent accepts write the same document, so their
   * transactions conflict and retry instead of overfilling it.
   */
  takeBatchSlot(
    batchId: Types.ObjectId,
    session: ClientSession,
  ): Promise<DriverInvitationBatchLean | null> {
    return this.batchesModel
      .findOneAndUpdate(
        {
          _id: batchId,
          $expr: { $lt: ['$acceptedCount', '$maxAccepted'] },
        },
        { $inc: { acceptedCount: 1 } },
        { returnDocument: 'after', session },
      )
      .lean<DriverInvitationBatchLean>()
      .exec();
  }

  /** Expires the batch's invitations that are still SENT. */
  async expirePendingInBatch(
    batchId: Types.ObjectId,
    session: ClientSession,
  ): Promise<void> {
    await this.driverInvitationsModel.updateMany(
      { batch: batchId, status: DriverInvitationStatus.SENT },
      { $set: { status: DriverInvitationStatus.EXPIRED } },
      { session },
    );
  }

  /**
   * Adds the driver to the car, only while `ownerId` still owns it. False
   * when nothing matched: the car changed owner (or was deleted).
   */
  async addDriverToCar(
    carId: Types.ObjectId,
    ownerId: Types.ObjectId,
    driverId: Types.ObjectId,
    session: ClientSession,
  ): Promise<boolean> {
    const result = await this.carsModel.updateOne(
      { _id: carId, owner: ownerId },
      { $addToSet: { drivers: driverId } },
      { session },
    );
    return result.matchedCount === 1;
  }

  /** Adds the driver to the owner's driver list, created on first use. */
  async addOwnerDriver(
    ownerId: Types.ObjectId,
    driverId: Types.ObjectId,
    session: ClientSession,
  ): Promise<void> {
    await this.ownerDriversModel.updateOne(
      { owner: ownerId },
      { $addToSet: { drivers: driverId } },
      { upsert: true, session },
    );
  }
}
