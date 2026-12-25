import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Car, CarDocument, CarLean } from './schemas/car.schema';
import { ClientSession, Model, Types } from 'mongoose';
import { CreateCarDto } from './dto/create-car.dto';
import { UpdateCarDto } from './dto/update-car.dto';
import { AdminUpdateCarDto } from './dto/admin-update-car.dto';
import {
  PaymentVerification,
  PaymentVerificationDocument,
} from '../payment-verifications/schemas/payment-verification.schema';
import { ACTIVE_PAYMENT_VERIFICATION_STATUSES } from '../payment-verifications/consts/payment-verification.constants';
import { toPlateKey } from './utils/plate-key';
import { CursorQuery, Page, paginate } from '../common/pagination';

/** `image` is the model's shared image, resolved by CarsService. */
type WithImage<T> = T & { image?: string };

/**
 * Writes can throw a MongoDB duplicate-key error (unique `plateKey`,
 * `nfcId`, `gpsId`); CarsService turns it into a 409.
 */
@Injectable()
export class CarsRepository {
  constructor(
    @InjectModel(Car.name) private readonly carsModel: Model<CarDocument>,
    @InjectModel(PaymentVerification.name)
    private readonly verificationsModel: Model<PaymentVerificationDocument>,
  ) {}

  async create(
    createCarDto: CreateCarDto & { image: string },
    session?: ClientSession,
  ): Promise<Car> {
    const owner = new Types.ObjectId(createCarDto.owner);

    const [car] = await this.carsModel.create(
      [
        {
          ...createCarDto,
          owner,
          plateKey: toPlateKey(createCarDto.licensePlate),
        },
      ],
      { session },
    );
    return car;
  }

  /** Matches on owner too, so a concurrent transfer cannot be overwritten. */
  async updateOwned(
    id: string,
    ownerId: string,
    updateCarDto: WithImage<UpdateCarDto>,
  ): Promise<Car | null> {
    return this.carsModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(id),
        owner: new Types.ObjectId(ownerId),
        deletedAt: null,
      },
      this.withPlateKey(updateCarDto),
      { runValidators: true, returnDocument: 'after' },
    );
  }

  async findById(id: string): Promise<CarLean | null> {
    return this.carsModel.findById(id).lean().exec();
  }

  async findActiveByNfcId(nfcId: string): Promise<CarLean | null> {
    return this.carsModel
      .findOne({ nfcId, isActive: true, deletedAt: null })
      .lean()
      .exec();
  }

  /** Index: `{ owner: 1, createdAt: -1, _id: -1 }`. */
  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CarLean>> {
    return paginate<CarDocument, CarLean>(
      this.carsModel,
      { owner: new Types.ObjectId(ownerId), deletedAt: null },
      query,
    );
  }

  /** Ids of all the owner's cars that are not deleted. */
  async findIdsByOwnerId(ownerId: string): Promise<string[]> {
    const cars = await this.carsModel
      .find({ owner: new Types.ObjectId(ownerId), deletedAt: null }, { _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    return cars.map(({ _id }) => _id.toString());
  }

  /** Index: `{ drivers: 1, createdAt: -1, _id: -1 }` (multikey). */
  findPageByDriverId(
    driverId: string,
    query: CursorQuery,
  ): Promise<Page<CarLean>> {
    return paginate<CarDocument, CarLean>(
      this.carsModel,
      { drivers: new Types.ObjectId(driverId), deletedAt: null },
      query,
    );
  }

  /** B-05: active cars the user drives, with the owner's name and photo. */
  async findDriving(userId: string): Promise<CarLean[]> {
    return this.carsModel
      .find({
        drivers: new Types.ObjectId(userId),
        isActive: true,
        deletedAt: null,
      })
      .populate('owner', 'name avatarUrl ciroId')
      .lean()
      .exec();
  }

  /** B-07: takes [driverId] out of the car's drivers. Matches on owner too. */
  async removeDriver(
    id: string,
    ownerId: string,
    driverId: string,
  ): Promise<Car | null> {
    return this.carsModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(id),
        owner: new Types.ObjectId(ownerId),
        deletedAt: null,
      },
      { $pull: { drivers: new Types.ObjectId(driverId) } },
      { returnDocument: 'after' },
    );
  }

  /** How many of the owner's other cars the driver still drives. */
  async countDrivenByOwner(
    ownerId: string,
    driverId: string,
    exceptCarId: string,
  ): Promise<number> {
    return this.carsModel.countDocuments({
      owner: new Types.ObjectId(ownerId),
      drivers: new Types.ObjectId(driverId),
      _id: { $ne: new Types.ObjectId(exceptCarId) },
      deletedAt: null,
    });
  }

  async exists(id: string): Promise<{ _id: Types.ObjectId } | null> {
    return this.carsModel.exists({ _id: id });
  }

  /** True when a session on the car is open and not idle past the TTL. */
  async hasOpenSession(id: string, notIdleSince: Date): Promise<boolean> {
    const open = await this.verificationsModel.exists({
      car: new Types.ObjectId(id),
      status: { $in: ACTIVE_PAYMENT_VERIFICATION_STATUSES },
      updatedAt: { $gte: notIdleSince },
    });
    return !!open;
  }

  /**
   * B-26: unpairs the car's tag. `$unset`, not `null`: the unique sparse
   * index on `nfcId` would count a stored null as a value.
   * Matches on owner too, so a concurrent transfer cannot be overwritten.
   */
  async unpairTagOwned(id: string, ownerId: string): Promise<Car | null> {
    return this.carsModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(id),
        owner: new Types.ObjectId(ownerId),
        deletedAt: null,
      },
      { $unset: { nfcId: 1 } },
      { returnDocument: 'after' },
    );
  }

  /** Soft delete: hidden from lists, plate and tag released, history kept (B-18, B-26). */
  async remove(id: string, session?: ClientSession): Promise<Car | null> {
    return this.softDelete({ _id: new Types.ObjectId(id) }, session);
  }

  /** Soft delete that matches on owner too. */
  async removeOwned(
    id: string,
    ownerId: string,
    session?: ClientSession,
  ): Promise<Car | null> {
    return this.softDelete(
      { _id: new Types.ObjectId(id), owner: new Types.ObjectId(ownerId) },
      session,
    );
  }

  /** Startup: fills `plateKey` on cars saved before B-18. Returns how many. */
  async backfillPlateKeys(): Promise<number> {
    const cars = await this.carsModel
      .find({ plateKey: { $exists: false }, deletedAt: null })
      .select('licensePlate')
      .lean()
      .exec();
    let filled = 0;
    for (const car of cars) {
      try {
        await this.carsModel.updateOne(
          { _id: car._id },
          { $set: { plateKey: toPlateKey(car.licensePlate) } },
        );
        filled++;
      } catch (error) {
        // Two old cars that fold to one plate: the first keeps the key.
        console.warn(`plateKey backfill skipped car ${String(car._id)}`, error);
      }
    }
    return filled;
  }

  /** The old unique index on `licensePlate` blocks plate reuse after delete. */
  async dropLegacyPlateIndex(): Promise<void> {
    try {
      await this.carsModel.collection.dropIndex('licensePlate_1');
    } catch {
      // Not present: nothing to do.
    }
  }

  // ----------------admin----------------

  async adminUpdate(
    id: string,
    adminUpdateCarDto: WithImage<AdminUpdateCarDto>,
  ): Promise<Car | null> {
    return this.carsModel.findOneAndUpdate(
      { _id: new Types.ObjectId(id), deletedAt: null },
      this.withPlateKey(adminUpdateCarDto),
      { runValidators: true, returnDocument: 'after' },
    );
  }

  private softDelete(
    filter: Record<string, unknown>,
    session?: ClientSession,
  ): Promise<Car | null> {
    return this.carsModel.findOneAndUpdate(
      { ...filter, deletedAt: null },
      {
        $set: { deletedAt: new Date(), isActive: false },
        // B-26: the tag is released with the plate, so it can be paired again.
        $unset: { plateKey: 1, nfcId: 1 },
      },
      { returnDocument: 'after', session },
    );
  }

  private withPlateKey<T extends { licensePlate?: string }>(
    dto: T,
  ): T & { plateKey?: string } {
    return typeof dto.licensePlate === 'string'
      ? { ...dto, plateKey: toPlateKey(dto.licensePlate) }
      : dto;
  }
}
