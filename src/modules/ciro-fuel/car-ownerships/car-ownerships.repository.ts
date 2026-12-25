import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { CreateCarOwnershipDto } from './dto/create-car-ownership.dto';
import { UpdateCarOwnershipDto } from './dto/update-car-ownership.dto';
import {
  CarOwnership,
  CarOwnershipDocument,
  CarOwnershipLean,
} from './schema/car-ownership.schema';
import { Car, CarDocument } from '../cars/schemas/car.schema';
import { runInTransaction } from '../common/run-in-transaction';
import {
  DriverInvitation,
  DriverInvitationDocument,
} from '../driver-invitations/schemas/driver-invitation.schema';
import { DriverInvitationStatus } from '../driver-invitations/enum/driver-invitation-status.enum';
import { CursorQuery, Page, paginate } from '../common/pagination';

/**
 * Writes can fail with a duplicate-key error (11000) on the unique
 * `{ owner, car }` index; the service maps it to 409.
 */
@Injectable()
export class CarOwnershipsRepository {
  constructor(
    @InjectModel(CarOwnership.name)
    private readonly carOwnershipsModel: Model<CarOwnershipDocument>,
    @InjectModel(Car.name) private readonly carsModel: Model<CarDocument>,
    @InjectModel(DriverInvitation.name)
    private readonly driverInvitationsModel: Model<DriverInvitationDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /** See `common/run-in-transaction.ts`: `fn` writes only through `session`. */
  runInTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return runInTransaction(this.connection, fn);
  }

  async create(
    createCarOwnershipDto: CreateCarOwnershipDto,
    session?: ClientSession,
  ): Promise<CarOwnershipDocument> {
    const { owner, car, ...ownership } = createCarOwnershipDto;

    const [created] = await this.carOwnershipsModel.create(
      [
        {
          ...ownership,
          owner: new Types.ObjectId(owner),
          car: new Types.ObjectId(car),
        },
      ],
      { session },
    );
    return created;
  }

  async carExists(carId: string): Promise<boolean> {
    return !!(await this.carsModel.exists({ _id: carId }));
  }

  /** Matches on owner too, so a user can never touch another user's record. */
  updateOwned(
    id: string,
    ownerId: string,
    updateCarOwnershipDto: UpdateCarOwnershipDto,
  ): Promise<CarOwnershipLean | null> {
    return this.carOwnershipsModel
      .findOneAndUpdate(
        { _id: new Types.ObjectId(id), owner: new Types.ObjectId(ownerId) },
        { $set: { category: updateCarOwnershipDto.category } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean<CarOwnershipLean>()
      .exec();
  }

  findOwned(
    id: string,
    ownerId: string,
    session?: ClientSession,
  ): Promise<CarOwnershipLean | null> {
    return this.carOwnershipsModel
      .findOne({
        _id: new Types.ObjectId(id),
        owner: new Types.ObjectId(ownerId),
      })
      .session(session ?? null)
      .lean<CarOwnershipLean>()
      .exec();
  }

  async existsForOwnerAndCar(ownerId: string, carId: string): Promise<boolean> {
    return !!(await this.carOwnershipsModel.exists({
      owner: new Types.ObjectId(ownerId),
      car: new Types.ObjectId(carId),
    }));
  }

  async countByCarId(carId: string, session?: ClientSession): Promise<number> {
    return this.carOwnershipsModel
      .countDocuments({ car: new Types.ObjectId(carId) })
      .session(session ?? null);
  }

  /** Id of the main owner (`Car.owner`), or null when the car is missing. */
  async findCarOwnerId(
    carId: string,
    session?: ClientSession,
  ): Promise<string | null> {
    const car = await this.carsModel
      .findById(carId, { owner: 1 })
      .session(session ?? null)
      .lean();
    return car ? (car.owner as Types.ObjectId).toString() : null;
  }

  /**
   * Like findCarOwnerId, but also writes the car, so concurrent transactions on
   * the same car conflict and retry instead of acting on stale counts.
   */
  async lockCarAndFindOwnerId(
    carId: string,
    session: ClientSession,
  ): Promise<string | null> {
    const car = await this.carsModel
      .findByIdAndUpdate(
        carId,
        { $set: { updatedAt: new Date() } },
        { session, projection: { owner: 1 }, returnDocument: 'after' },
      )
      .lean();
    return car ? (car.owner as Types.ObjectId).toString() : null;
  }

  /** The owner's record for the car, created if they have none. */
  async findOrCreate(
    ownerId: string,
    carId: string,
    category: string,
    session?: ClientSession,
  ): Promise<CarOwnershipLean> {
    const ownership = await this.carOwnershipsModel
      .findOneAndUpdate(
        { owner: new Types.ObjectId(ownerId), car: new Types.ObjectId(carId) },
        { $setOnInsert: { category } },
        { upsert: true, returnDocument: 'after', session },
      )
      .lean<CarOwnershipLean>()
      .exec();

    if (!ownership) {
      throw new Error('Car ownership upsert returned no document');
    }

    return ownership;
  }

  async deleteAllByCarAndOwner(
    carId: string,
    ownerId: string,
    session?: ClientSession,
  ): Promise<void> {
    await this.carOwnershipsModel.deleteMany(
      {
        car: new Types.ObjectId(carId),
        owner: new Types.ObjectId(ownerId),
      },
      { session },
    );
  }

  findById(
    id: string,
    session?: ClientSession,
  ): Promise<CarOwnershipLean | null> {
    return this.carOwnershipsModel
      .findById(id)
      .session(session ?? null)
      .lean<CarOwnershipLean>()
      .exec();
  }

  delete(
    id: string,
    session?: ClientSession,
  ): Promise<CarOwnershipLean | null> {
    return this.carOwnershipsModel
      .findByIdAndDelete(id, { session })
      .lean<CarOwnershipLean>()
      .exec();
  }

  async deleteAllByCarId(
    carId: string,
    session?: ClientSession,
  ): Promise<void> {
    await this.carOwnershipsModel.deleteMany(
      { car: new Types.ObjectId(carId) },
      { session },
    );
  }

  /**
   * Deletes the car's unanswered (SENT) driver invitations, so none can be
   * accepted after the car is deleted or changes owner. Answered ones stay
   * as history. Index: `{ car: 1, status: 1 }`.
   */
  async deleteOpenInvitationsByCarId(
    carId: string,
    session?: ClientSession,
  ): Promise<void> {
    await this.driverInvitationsModel.deleteMany(
      {
        car: new Types.ObjectId(carId),
        status: DriverInvitationStatus.SENT,
      },
      { session },
    );
  }

  /**
   * Deletes the user's ownerships of other people's cars. The one of a car
   * they still own as main owner stays: it goes with the car.
   */
  async deleteCoOwnerships(userId: string): Promise<void> {
    const owner = new Types.ObjectId(userId);
    const own = await this.carsModel
      .find({ owner, deletedAt: null }, { _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    await this.carOwnershipsModel.deleteMany({
      owner,
      car: { $nin: own.map(({ _id }) => _id) },
    });
  }

  /** Deletes unanswered driver invitations the user sent or received. */
  async deleteOpenInvitationsOfUser(userId: string): Promise<void> {
    const id = new Types.ObjectId(userId);
    await this.driverInvitationsModel.deleteMany({
      $or: [{ owner: id }, { driver: id }],
      status: DriverInvitationStatus.SENT,
    });
  }

  /** Index: `{ owner: 1, createdAt: -1, _id: -1 }`. */
  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CarOwnershipLean>> {
    return paginate<CarOwnershipDocument, CarOwnershipLean>(
      this.carOwnershipsModel,
      { owner: new Types.ObjectId(ownerId) },
      query,
    );
  }
}
