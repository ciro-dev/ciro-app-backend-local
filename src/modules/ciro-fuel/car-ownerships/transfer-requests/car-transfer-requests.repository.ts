import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import {
  CarTransferRequest,
  CarTransferRequestDocument,
  CarTransferRequestLean,
} from './schemas/car-transfer-request.schema';
import { CarTransferStatus } from './enum/car-transfer-status.enum';
import { Car, CarDocument } from '../../cars/schemas/car.schema';
import {
  OwnerDrivers,
  OwnerDriversDocument,
} from '../../owner-drivers/schemas/owner-drivers.schema';
import { CursorQuery, Page, paginate } from '../../common/pagination';

/** The side of a transfer request a user is on. */
export type TransferParty = 'fromOwner' | 'toOwner';

function partyFilter(
  party: TransferParty,
  userId: string,
): { fromOwner: Types.ObjectId } | { toOwner: Types.ObjectId } {
  const id = new Types.ObjectId(userId);
  return party === 'fromOwner' ? { fromOwner: id } : { toOwner: id };
}

export interface NewCarTransferRequest {
  car: string;
  fromOwner: string;
  toOwner: string;
  keepDrivers: boolean;
  expiresAt: Date;
}

/**
 * `create` can fail with a duplicate-key error (11000) on the one-pending-per-car
 * index; the service maps it to 409.
 */
@Injectable()
export class CarTransferRequestsRepository {
  constructor(
    @InjectModel(CarTransferRequest.name)
    private readonly transferRequestsModel: Model<CarTransferRequestDocument>,
    @InjectModel(Car.name) private readonly carsModel: Model<CarDocument>,
    @InjectModel(OwnerDrivers.name)
    private readonly ownerDriversModel: Model<OwnerDriversDocument>,
  ) {}

  async create(
    request: NewCarTransferRequest,
  ): Promise<CarTransferRequestDocument> {
    return this.transferRequestsModel.create({
      car: new Types.ObjectId(request.car),
      fromOwner: new Types.ObjectId(request.fromOwner),
      toOwner: new Types.ObjectId(request.toOwner),
      keepDrivers: request.keepDrivers,
      expiresAt: request.expiresAt,
    });
  }

  findById(id: string): Promise<CarTransferRequestLean | null> {
    return this.transferRequestsModel
      .findById(id)
      .lean<CarTransferRequestLean>()
      .exec();
  }

  /** Index: `{ <party>: 1, createdAt: -1, _id: -1 }`. */
  findPage(
    party: TransferParty,
    userId: string,
    query: CursorQuery,
  ): Promise<Page<CarTransferRequestLean>> {
    return paginate<CarTransferRequestDocument, CarTransferRequestLean>(
      this.transferRequestsModel,
      partyFilter(party, userId),
      query,
    );
  }

  /**
   * Moves a PENDING, unexpired request that `userId` is the `party` of to
   * `status`, atomically. Null when no request matches: the service then
   * reads it again to tell 404, 409 and 410 apart.
   */
  transition(
    id: string,
    party: TransferParty,
    userId: string,
    status: CarTransferStatus,
    now: Date,
    session?: ClientSession,
  ): Promise<CarTransferRequestLean | null> {
    return this.transferRequestsModel
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(id),
          ...partyFilter(party, userId),
          status: CarTransferStatus.PENDING,
          expiresAt: { $gt: now },
        },
        { $set: { status } },
        { returnDocument: 'after', session },
      )
      .lean<CarTransferRequestLean>()
      .exec();
  }

  async markExpired(id: string): Promise<void> {
    await this.transferRequestsModel.updateOne(
      { _id: new Types.ObjectId(id), status: CarTransferStatus.PENDING },
      { $set: { status: CarTransferStatus.EXPIRED } },
    );
  }

  /**
   * Marks the car's overdue PENDING request EXPIRED. The partial unique index
   * still counts it as open, so it would otherwise block a new request.
   */
  async expireOverdueForCar(carId: string, now: Date): Promise<void> {
    await this.transferRequestsModel.updateMany(
      {
        car: new Types.ObjectId(carId),
        status: CarTransferStatus.PENDING,
        expiresAt: { $lte: now },
      },
      { $set: { status: CarTransferStatus.EXPIRED } },
    );
  }

  /** For an admin's forced transfer: the open request no longer applies. */
  async cancelPendingForCar(
    carId: string,
    session: ClientSession,
  ): Promise<void> {
    await this.transferRequestsModel.updateMany(
      { car: new Types.ObjectId(carId), status: CarTransferStatus.PENDING },
      { $set: { status: CarTransferStatus.CANCELLED } },
      { session },
    );
  }

  /** For a car being deleted. Answered requests stay as history. */
  async deletePendingForCar(
    carId: string,
    session: ClientSession,
  ): Promise<void> {
    await this.transferRequestsModel.deleteMany(
      { car: new Types.ObjectId(carId), status: CarTransferStatus.PENDING },
      { session },
    );
  }

  /** For a deleted account: cancels the open transfers it is a side of. */
  async cancelPendingOfUser(userId: string): Promise<void> {
    await this.transferRequestsModel.updateMany(
      {
        $or: [partyFilter('fromOwner', userId), partyFilter('toOwner', userId)],
        status: CarTransferStatus.PENDING,
      },
      { $set: { status: CarTransferStatus.CANCELLED } },
    );
  }

  /**
   * For a deleted account: takes the user off the drivers of every car and
   * off every owner's driver list, and deletes their own driver list.
   */
  async removeDriverEverywhere(userId: string): Promise<void> {
    const id = new Types.ObjectId(userId);
    await this.carsModel.updateMany(
      { drivers: id },
      { $pull: { drivers: id } },
    );
    await this.ownerDriversModel.updateMany(
      { drivers: id },
      { $pull: { drivers: id } },
    );
    await this.ownerDriversModel.deleteOne({ owner: id });
  }

  /**
   * Sets `Car.owner` to `toOwnerId`, only if it is still `fromOwnerId`, so a
   * stale request or a concurrent transfer cannot win. With `keepDrivers` the
   * new owner is taken off the drivers (an owner does not drive their own
   * car); without it the drivers are cleared.
   * Returns the car's drivers after the move, or null when nothing matched.
   */
  async moveCar(
    carId: string,
    fromOwnerId: string,
    toOwnerId: string,
    keepDrivers: boolean,
    session: ClientSession,
  ): Promise<Types.ObjectId[] | null> {
    const toOwner = new Types.ObjectId(toOwnerId);
    const filter = {
      _id: new Types.ObjectId(carId),
      owner: new Types.ObjectId(fromOwnerId),
    };
    const options = {
      returnDocument: 'after' as const,
      projection: { drivers: 1 },
      session,
    };

    const query = keepDrivers
      ? this.carsModel.findOneAndUpdate(
          filter,
          { $set: { owner: toOwner }, $pull: { drivers: toOwner } },
          options,
        )
      : this.carsModel.findOneAndUpdate(
          filter,
          { $set: { owner: toOwner, drivers: [] } },
          options,
        );

    const car = await query.lean<{ drivers?: Types.ObjectId[] }>().exec();
    return car ? (car.drivers ?? []) : null;
  }

  /**
   * Adds kept drivers to the new owner's driver list (created on first use),
   * so the new owner can manage them.
   */
  async addOwnerDrivers(
    ownerId: string,
    driverIds: Types.ObjectId[],
    session: ClientSession,
  ): Promise<void> {
    if (driverIds.length === 0) return;

    await this.ownerDriversModel.updateOne(
      { owner: new Types.ObjectId(ownerId) },
      { $addToSet: { drivers: { $each: driverIds } } },
      { upsert: true, session },
    );
  }
}
