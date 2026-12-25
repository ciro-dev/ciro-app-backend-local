import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateCarDto } from './dto/create-car.dto';
import { UpdateCarDto } from './dto/update-car.dto';
import { CarsRepository } from './cars.repository';
import { UsersService } from '../../users/users.service';
import { Car, CarLean } from './schemas/car.schema';
import { AdminUpdateCarDto } from './dto/admin-update-car.dto';
import { CarOwnershipsService } from '../car-ownerships/car-ownerships.service';
import { CarModelImagesService } from '../car-model-images/car-model-images.service';
import { OwnerDriversService } from '../owner-drivers/owner-drivers.service';
import { toIdString } from '../mapper.utils';
import { CursorQuery, Page } from '../common/pagination';
import { rethrowDuplicateKey } from '../common/errors';
import { isDuplicateKeyError } from '../../wallet/ledger.errors';
import {
  FuelErrorCode,
  fuelException,
  type FuelErrorCodeValue,
} from '../fuel-error-codes';
import { CIRO_FUEL_PAYMENT_VERIFICATION_SESSION_TTL_MS } from '../payment-verifications/consts/payment-verification.constants';
import {
  CAR_ALREADY_EXISTS,
  CAR_NOT_FOUND,
  DRIVER_NOT_ON_CAR,
  GPS_ID_TAKEN,
  LICENSE_PLATE_TAKEN,
  NFC_ID_TAKEN,
  ONLY_MAIN_OWNER,
} from './consts/car.constants';

export { CAR_NOT_FOUND, DRIVER_NOT_ON_CAR, ONLY_MAIN_OWNER };

const OWNER_NOT_FOUND = 'Owner not found';

/** Unique car fields, the 409 message and the fuel error code for each. */
const UNIQUE_FIELD_ERRORS: [
  field: string,
  message: string,
  code: FuelErrorCodeValue,
][] = [
  ['plateKey', LICENSE_PLATE_TAKEN, FuelErrorCode.PLATE_TAKEN],
  ['licensePlate', LICENSE_PLATE_TAKEN, FuelErrorCode.PLATE_TAKEN],
  ['nfcId', NFC_ID_TAKEN, FuelErrorCode.DEVICE_TAKEN],
  ['gpsId', GPS_ID_TAKEN, FuelErrorCode.DEVICE_TAKEN],
];

/** A duplicate-key error becomes a 409 naming the field; others rethrow. */
function rethrowCarConflict(error: unknown): never {
  for (const [field, message, code] of UNIQUE_FIELD_ERRORS) {
    if (isDuplicateKeyError(error, field)) {
      throw fuelException(ConflictException, code, message);
    }
  }
  rethrowDuplicateKey(error, CAR_ALREADY_EXISTS);
}

function carNotFound() {
  return fuelException(
    NotFoundException,
    FuelErrorCode.CAR_NOT_FOUND,
    CAR_NOT_FOUND,
  );
}

function onlyMainOwner() {
  return fuelException(
    ForbiddenException,
    FuelErrorCode.NOT_CAR_OWNER,
    ONLY_MAIN_OWNER,
  );
}

function ownerNotFound() {
  return fuelException(
    NotFoundException,
    FuelErrorCode.NOT_FOUND,
    OWNER_NOT_FOUND,
  );
}

@Injectable()
export class CarsService {
  constructor(
    private readonly carsRepository: CarsRepository,
    private readonly usersService: UsersService,
    private readonly carOwnershipsService: CarOwnershipsService,
    private readonly carModelImagesService: CarModelImagesService,
    private readonly ownerDriversService: OwnerDriversService,
  ) {}

  /** The car gets its model's shared image, created for a new model. */
  async create(createCarDto: CreateCarDto): Promise<Car> {
    const ownerExists = await this.usersService.exists(createCarDto.owner);

    if (!ownerExists) {
      throw ownerNotFound();
    }

    // Outside the transaction: a new model generates its image once.
    const image = await this.carModelImagesService.getImageFor(
      createCarDto.brand,
      createCarDto.model,
    );

    try {
      return await this.carOwnershipsService.runInTransaction(
        async (session) => {
          const car = await this.carsRepository.create(
            { ...createCarDto, image },
            session,
          );
          await this.carOwnershipsService.createForNewCar(
            createCarDto.owner,
            toIdString(car._id),
            session,
          );
          return car;
        },
      );
    } catch (error) {
      rethrowCarConflict(error);
    }
  }

  /** The caller's own cars. The JWT already proves the user exists. */
  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CarLean>> {
    return this.carsRepository.findPageByOwnerId(ownerId, query);
  }

  /** Admin view of any owner's cars: 404 when the owner does not exist. */
  async adminFindPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CarLean>> {
    const ownerExists = await this.usersService.exists(ownerId);

    if (!ownerExists) {
      throw ownerNotFound();
    }

    return this.carsRepository.findPageByOwnerId(ownerId, query);
  }

  findPageByDriverId(
    driverId: string,
    query: CursorQuery,
  ): Promise<Page<CarLean>> {
    return this.carsRepository.findPageByDriverId(driverId, query);
  }

  /** B-05: active cars the user drives, with the owner populated. */
  findDriving(userId: string): Promise<CarLean[]> {
    return this.carsRepository.findDriving(userId);
  }

  /** Tag ids are compared trimmed and upper-case (B-10). */
  async findActiveByNfcId(id: string): Promise<CarLean> {
    const car = await this.carsRepository.findActiveByNfcId(
      (id ?? '').trim().toUpperCase(),
    );

    if (!car) {
      throw carNotFound();
    }

    return car;
  }

  /**
   * The active car behind a QR code, for its main owner, a co-owner or a
   * driver. Anyone else gets 404, so a scanned code reveals nothing.
   */
  async findViewableByNfcId(nfcId: string, userId: string): Promise<CarLean> {
    const car = await this.findActiveByNfcId(nfcId);

    if (!(await this.canView(car, userId))) {
      throw carNotFound();
    }

    return car;
  }

  async findById(id: string): Promise<CarLean> {
    const car = await this.carsRepository.findById(id);

    if (!car) {
      throw carNotFound();
    }

    return car;
  }

  async exists(id: string): Promise<boolean> {
    return !!(await this.carsRepository.exists(id));
  }

  /** The main owner, a co-owner or a driver of the car; anyone else gets 404. */
  async findViewable(id: string, userId: string): Promise<CarLean> {
    const car = await this.findById(id);

    if (car.deletedAt || !(await this.canView(car, userId))) {
      throw carNotFound();
    }

    return car;
  }

  async updateOwned(
    id: string,
    userId: string,
    updateCarDto: UpdateCarDto,
  ): Promise<Car> {
    const current = await this.assertMainOwner(id, userId);
    const changes = await this.withModelImage(updateCarDto, current);

    let car: Car | null;
    try {
      car = await this.carsRepository.updateOwned(id, userId, changes);
    } catch (error) {
      rethrowCarConflict(error);
    }

    // The car was transferred between the check and the write.
    if (!car) {
      throw onlyMainOwner();
    }

    return car;
  }

  /** B-26: the main owner unpairs the car's tag. The car can't be fueled until a new one is paired. */
  async unpairTag(id: string, userId: string): Promise<Car> {
    await this.assertMainOwner(id, userId);

    const car = await this.carsRepository.unpairTagOwned(id, userId);

    // The car was transferred between the check and the write.
    if (!car) {
      throw onlyMainOwner();
    }

    return car;
  }

  /**
   * Soft-deletes the car (B-18) with its ownerships and open driver
   * invitations. Refused while a fueling session is in progress.
   */
  async removeOwned(id: string, userId: string): Promise<Car> {
    await this.assertMainOwner(id, userId);
    await this.assertNoOpenSession(id);

    return this.carOwnershipsService.runInTransaction(async (session) => {
      const car = await this.carsRepository.removeOwned(id, userId, session);

      if (!car) {
        throw onlyMainOwner();
      }

      await this.carOwnershipsService.removeCarDependents(id, session);

      return car;
    });
  }

  /**
   * For a deleted account: removes every car of the user, as `removeOwned`
   * does. Answers how many are left because a fueling session on them is in
   * progress; call it again for those later.
   */
  async removeAllOwned(userId: string): Promise<{ left: number }> {
    let left = 0;
    for (const id of await this.carsRepository.findIdsByOwnerId(userId)) {
      if (await this.hasOpenSession(id)) {
        left++;
        continue;
      }
      await this.removeOwned(id, userId);
    }
    return { left };
  }

  /**
   * B-07: the main owner removes a driver from one car. The driver stays on
   * the owner's driver list only while they still drive another of the
   * owner's cars.
   */
  async removeDriver(
    id: string,
    userId: string,
    driverId: string,
  ): Promise<Car> {
    const car = await this.assertMainOwner(id, userId);

    if (
      !(car.drivers ?? []).some((driver) => toIdString(driver) === driverId)
    ) {
      throw fuelException(
        NotFoundException,
        FuelErrorCode.NOT_FOUND,
        DRIVER_NOT_ON_CAR,
      );
    }

    const updated = await this.carsRepository.removeDriver(
      id,
      userId,
      driverId,
    );

    if (!updated) {
      throw onlyMainOwner();
    }

    const others = await this.carsRepository.countDrivenByOwner(
      userId,
      driverId,
      id,
    );
    if (others === 0) {
      try {
        await this.ownerDriversService.removeDriver(userId, driverId);
      } catch (error) {
        // Not on the list (an older car): nothing to remove.
        if (!(error instanceof NotFoundException)) throw error;
      }
    }

    return updated;
  }

  // ----------------admin----------------

  async adminUpdate(
    id: string,
    adminUpdateCarDto: AdminUpdateCarDto,
  ): Promise<Car> {
    // The current car supplies the brand or model the update leaves unchanged.
    const changes = await this.withModelImage(adminUpdateCarDto, () =>
      this.findById(id),
    );

    let car: Car | null;
    try {
      car = await this.carsRepository.adminUpdate(id, changes);
    } catch (error) {
      rethrowCarConflict(error);
    }

    if (!car) {
      throw carNotFound();
    }

    return car;
  }

  /** Soft-deletes the car with its ownerships and open driver invitations. */
  async adminRemove(id: string): Promise<Car> {
    await this.assertNoOpenSession(id);

    return this.carOwnershipsService.runInTransaction(async (session) => {
      const car = await this.carsRepository.remove(id, session);

      if (!car) {
        throw carNotFound();
      }

      await this.carOwnershipsService.removeCarDependents(id, session);

      return car;
    });
  }

  /**
   * A changed brand or model brings that brand and model's image along.
   * `current` is the car before the update, or a loader for it.
   */
  private async withModelImage<T extends { brand?: string; model?: string }>(
    changes: T,
    current: CarLean | (() => Promise<CarLean>),
  ): Promise<T & { image?: string }> {
    if (changes.brand === undefined && changes.model === undefined) {
      return changes;
    }
    const car = typeof current === 'function' ? await current() : current;
    const image = await this.carModelImagesService.getImageFor(
      changes.brand ?? car.brand,
      changes.model ?? car.model,
    );
    return { ...changes, image };
  }

  /** 409 while a session on the car is open and not idle past the TTL. */
  private async assertNoOpenSession(id: string): Promise<void> {
    if (await this.hasOpenSession(id)) {
      throw fuelException(
        ConflictException,
        FuelErrorCode.CAR_SESSION_ACTIVE,
        'The car has a fueling session in progress',
      );
    }
  }

  private hasOpenSession(id: string): Promise<boolean> {
    const notIdleSince = new Date(
      Date.now() - CIRO_FUEL_PAYMENT_VERIFICATION_SESSION_TTL_MS,
    );
    return this.carsRepository.hasOpenSession(id, notIdleSince);
  }

  // ----------------access----------------

  /** 404 for strangers (ids are not probeable), 403 for co-owners and drivers. */
  private async assertMainOwner(id: string, userId: string): Promise<CarLean> {
    const car = await this.findById(id);

    if (car.deletedAt) {
      throw carNotFound();
    }

    if (toIdString(car.owner) === userId) {
      return car;
    }

    if (await this.canView(car, userId)) {
      throw onlyMainOwner();
    }

    throw carNotFound();
  }

  private async canView(car: CarLean, userId: string): Promise<boolean> {
    if (toIdString(car.owner) === userId) return true;
    if ((car.drivers ?? []).some((driver) => toIdString(driver) === userId)) {
      return true;
    }
    return this.carOwnershipsService.hasOwnership(userId, toIdString(car._id));
  }
}
