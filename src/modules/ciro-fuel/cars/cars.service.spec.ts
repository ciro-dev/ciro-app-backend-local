import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CarSchema } from './schemas/car.schema';
import {
  GPS_ID_TAKEN,
  LICENSE_PLATE_TAKEN,
  NFC_ID_TAKEN,
} from './consts/car.constants';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { UsersService } from '../../users/users.service';
import { OwnerDriversService } from '../owner-drivers/owner-drivers.service';
import { CarsRepository } from './cars.repository';
import { CarsService } from './cars.service';
import { CarOwnershipsService } from '../car-ownerships/car-ownerships.service';
import { CarModelImagesService } from '../car-model-images/car-model-images.service';
import { AdminUpdateCarDto } from './dto/admin-update-car.dto';
import { CreateCarDto } from './dto/create-car.dto';
import { UpdateCarDto } from './dto/update-car.dto';
import { VehicleCategory } from './enum/vehicle-category.enum';
import { OwnershipCategory } from './enum/ownership-category.enum';
import { Car } from './schemas/car.schema';
import { FuelTypes } from '../fuel-prices/enum/fuel-types-enum';

jest.mock('@nestjs/mapped-types', () => ({
  PartialType: (Base: new () => object) => class extends Base {},
}));

describe('CarsService', () => {
  let service: CarsService;
  let carsRepository: {
    create: jest.Mock;
    findPageByOwnerId: jest.Mock;
    findIdsByOwnerId: jest.Mock;
    findPageByDriverId: jest.Mock;
    findById: jest.Mock;
    findActiveByNfcId: jest.Mock;
    hasOpenSession: jest.Mock;
    updateOwned: jest.Mock;
    remove: jest.Mock;
    removeOwned: jest.Mock;
    removeDriver: jest.Mock;
    adminUpdate: jest.Mock;
    findDriving: jest.Mock;
    countDrivenByOwner: jest.Mock;
    unpairTagOwned: jest.Mock;
  };
  let usersService: { exists: jest.Mock };
  let ownerDriversService: { removeDriver: jest.Mock };
  let carOwnershipsService: {
    createForNewCar: jest.Mock;
    removeCarDependents: jest.Mock;
    runInTransaction: jest.Mock;
    hasOwnership: jest.Mock;
  };
  let carModelImagesService: { getImageFor: jest.Mock };
  const session = {};
  const modelImage = '/uploads/car-models/corolla.png';

  const ownerId = '507f1f77bcf86cd799439011';
  const driverId = '507f1f77bcf86cd799439021';
  const strangerId = '507f1f77bcf86cd799439031';
  const carId = '507f1f77bcf86cd799439012';
  const now = new Date('2026-01-01T00:00:00.000Z');
  const car: Car = {
    _id: new Types.ObjectId(carId),
    model: 'Camry',
    brand: 'Toyota',
    licensePlate: 'ABD1234',
    vehicleCategory: VehicleCategory.SEDAN,
    fuelType: FuelTypes.GASOLINE_91,
    lifeTimeKilometers: 12000,
    image: 'https://example.com/car.jpg',
    isActive: true,
    owner: new Types.ObjectId(ownerId),
    drivers: [new Types.ObjectId(driverId)],
    isGpsEnabled: false,
    tankCapacity: 60,
    ownershipCategory: OwnershipCategory.PRIVATE,
    createdAt: now,
    updatedAt: now,
  };
  const query = { limit: 10 };
  const page = { items: [car], nextCursor: null };
  const createCarDto: CreateCarDto = {
    model: car.model,
    brand: car.brand,
    licensePlate: car.licensePlate,
    vehicleCategory: car.vehicleCategory,
    fuelType: car.fuelType,
    lifeTimeKilometers: car.lifeTimeKilometers,
    isActive: true,
    owner: ownerId,
    tankCapacity: car.tankCapacity,
  };

  beforeEach(async () => {
    carsRepository = {
      create: jest.fn(),
      findPageByOwnerId: jest.fn(),
      findIdsByOwnerId: jest.fn().mockResolvedValue([]),
      findPageByDriverId: jest.fn(),
      findById: jest.fn(),
      findActiveByNfcId: jest.fn(),
      hasOpenSession: jest.fn().mockResolvedValue(false),
      updateOwned: jest.fn(),
      remove: jest.fn(),
      removeOwned: jest.fn(),
      removeDriver: jest.fn(),
      adminUpdate: jest.fn(),
      findDriving: jest.fn(),
      countDrivenByOwner: jest.fn(),
      unpairTagOwned: jest.fn(),
    };
    usersService = { exists: jest.fn() };
    ownerDriversService = { removeDriver: jest.fn().mockResolvedValue({}) };
    carOwnershipsService = {
      createForNewCar: jest.fn(),
      removeCarDependents: jest.fn(),
      runInTransaction: jest.fn((fn: (s: unknown) => unknown) => fn(session)),
      hasOwnership: jest.fn().mockResolvedValue(false),
    };
    carModelImagesService = {
      getImageFor: jest.fn().mockResolvedValue(modelImage),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CarsService,
        { provide: CarOwnershipsService, useValue: carOwnershipsService },
        { provide: CarModelImagesService, useValue: carModelImagesService },
        { provide: CarsRepository, useValue: carsRepository },
        { provide: UsersService, useValue: usersService },
        { provide: OwnerDriversService, useValue: ownerDriversService },
      ],
    }).compile();

    service = module.get<CarsService>(CarsService);
  });

  describe('create', () => {
    it("creates a car with its model's image and its ownership in one transaction", async () => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.create.mockResolvedValue(car);

      await expect(service.create(createCarDto)).resolves.toBe(car);
      expect(carModelImagesService.getImageFor).toHaveBeenCalledWith(
        'Toyota',
        'Camry',
      );
      expect(carsRepository.create).toHaveBeenCalledWith(
        { ...createCarDto, image: modelImage },
        session,
      );
      expect(carOwnershipsService.createForNewCar).toHaveBeenCalledWith(
        ownerId,
        carId,
        session,
      );
    });

    it('fails the transaction when the ownership cannot be created', async () => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.create.mockResolvedValue(car);
      carOwnershipsService.createForNewCar.mockRejectedValue(new Error('boom'));

      await expect(service.create(createCarDto)).rejects.toThrow('boom');
    });

    it('rejects creation when its owner does not exist', async () => {
      usersService.exists.mockResolvedValue(false);

      await expect(service.create(createCarDto)).rejects.toThrow(
        new NotFoundException('Owner not found'),
      );
      expect(carsRepository.create).not.toHaveBeenCalled();
      expect(carModelImagesService.getImageFor).not.toHaveBeenCalled();
    });
  });

  describe('findPageByOwnerId', () => {
    it("returns the caller's page without an owner lookup", async () => {
      carsRepository.findPageByOwnerId.mockResolvedValue(page);

      await expect(service.findPageByOwnerId(ownerId, query)).resolves.toBe(
        page,
      );
      expect(carsRepository.findPageByOwnerId).toHaveBeenCalledWith(
        ownerId,
        query,
      );
      expect(usersService.exists).not.toHaveBeenCalled();
    });
  });

  describe('adminFindPageByOwnerId', () => {
    it('returns the owner page when the owner exists', async () => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.findPageByOwnerId.mockResolvedValue(page);

      await expect(
        service.adminFindPageByOwnerId(ownerId, query),
      ).resolves.toBe(page);
      expect(carsRepository.findPageByOwnerId).toHaveBeenCalledWith(
        ownerId,
        query,
      );
    });

    it('rejects when the owner does not exist', async () => {
      usersService.exists.mockResolvedValue(false);

      await expect(
        service.adminFindPageByOwnerId(ownerId, query),
      ).rejects.toThrow(new NotFoundException('Owner not found'));
      expect(carsRepository.findPageByOwnerId).not.toHaveBeenCalled();
    });
  });

  it('lists the cars a user drives', async () => {
    carsRepository.findPageByDriverId.mockResolvedValue(page);

    await expect(service.findPageByDriverId(driverId, query)).resolves.toBe(
      page,
    );
    expect(carsRepository.findPageByDriverId).toHaveBeenCalledWith(
      driverId,
      query,
    );
  });

  describe('findViewable', () => {
    beforeEach(() => {
      carsRepository.findById.mockResolvedValue(car);
    });

    it.each([
      ['main owner', ownerId],
      ['driver', driverId],
    ])('returns the car to its %s', async (_label, userId) => {
      await expect(service.findViewable(carId, userId)).resolves.toBe(car);
    });

    it('returns the car to a co-owner', async () => {
      carOwnershipsService.hasOwnership.mockResolvedValue(true);

      await expect(service.findViewable(carId, strangerId)).resolves.toBe(car);
      expect(carOwnershipsService.hasOwnership).toHaveBeenCalledWith(
        strangerId,
        carId,
      );
    });

    it('hides the car from anyone else', async () => {
      await expect(service.findViewable(carId, strangerId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects when the car is missing', async () => {
      carsRepository.findById.mockResolvedValue(null);

      await expect(service.findViewable(carId, ownerId)).rejects.toThrow(
        new NotFoundException('Car not found'),
      );
    });
  });

  describe('updateOwned', () => {
    const updateCarDto: UpdateCarDto = { model: 'Corolla' };

    beforeEach(() => {
      carsRepository.findById.mockResolvedValue(car);
    });

    it("updates the car for its main owner, with the new model's image", async () => {
      carsRepository.updateOwned.mockResolvedValue(car);

      await expect(
        service.updateOwned(carId, ownerId, updateCarDto),
      ).resolves.toBe(car);
      // The brand the update leaves unchanged comes from the car.
      expect(carModelImagesService.getImageFor).toHaveBeenCalledWith(
        'Toyota',
        'Corolla',
      );
      expect(carsRepository.updateOwned).toHaveBeenCalledWith(carId, ownerId, {
        model: 'Corolla',
        image: modelImage,
      });
    });

    it('keeps the image when the model does not change', async () => {
      carsRepository.updateOwned.mockResolvedValue(car);

      await service.updateOwned(carId, ownerId, { lifeTimeKilometers: 13000 });

      expect(carModelImagesService.getImageFor).not.toHaveBeenCalled();
      expect(carsRepository.updateOwned).toHaveBeenCalledWith(carId, ownerId, {
        lifeTimeKilometers: 13000,
      });
    });

    it('forbids a driver', async () => {
      await expect(
        service.updateOwned(carId, driverId, updateCarDto),
      ).rejects.toThrow(ForbiddenException);
      expect(carsRepository.updateOwned).not.toHaveBeenCalled();
    });

    it('forbids a co-owner', async () => {
      carOwnershipsService.hasOwnership.mockResolvedValue(true);

      await expect(
        service.updateOwned(carId, strangerId, updateCarDto),
      ).rejects.toThrow(ForbiddenException);
      expect(carsRepository.updateOwned).not.toHaveBeenCalled();
    });

    it('hides the car from anyone else', async () => {
      await expect(
        service.updateOwned(carId, strangerId, updateCarDto),
      ).rejects.toThrow(NotFoundException);
      expect(carsRepository.updateOwned).not.toHaveBeenCalled();
    });
  });

  describe('removeOwned', () => {
    beforeEach(() => {
      carsRepository.findById.mockResolvedValue(car);
    });

    it('removes the car and its dependents in one transaction', async () => {
      carsRepository.removeOwned.mockResolvedValue(car);

      await expect(service.removeOwned(carId, ownerId)).resolves.toBe(car);
      expect(carsRepository.removeOwned).toHaveBeenCalledWith(
        carId,
        ownerId,
        session,
      );
      expect(carOwnershipsService.removeCarDependents).toHaveBeenCalledWith(
        carId,
        session,
      );
    });

    it('forbids a driver', async () => {
      await expect(service.removeOwned(carId, driverId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(carsRepository.removeOwned).not.toHaveBeenCalled();
    });
  });

  describe('removeDriver', () => {
    beforeEach(() => {
      carsRepository.findById.mockResolvedValue(car);
    });

    it('removes a driver from the car', async () => {
      carsRepository.removeDriver.mockResolvedValue(car);

      await expect(
        service.removeDriver(carId, ownerId, driverId),
      ).resolves.toBe(car);
      expect(carsRepository.removeDriver).toHaveBeenCalledWith(
        carId,
        ownerId,
        driverId,
      );
    });

    it('rejects a driver who is not on the car', async () => {
      await expect(
        service.removeDriver(carId, ownerId, strangerId),
      ).rejects.toThrow(
        new NotFoundException('Driver is not assigned to this car'),
      );
      expect(carsRepository.removeDriver).not.toHaveBeenCalled();
    });

    it('forbids the driver removing themselves', async () => {
      await expect(
        service.removeDriver(carId, driverId, driverId),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('adminUpdate', () => {
    const adminUpdateCarDto: AdminUpdateCarDto = { isGpsEnabled: true };

    it('returns the updated car', async () => {
      carsRepository.adminUpdate.mockResolvedValue(car);

      await expect(service.adminUpdate(carId, adminUpdateCarDto)).resolves.toBe(
        car,
      );
      expect(carsRepository.adminUpdate).toHaveBeenCalledWith(
        carId,
        adminUpdateCarDto,
      );
    });

    it('rejects when the car is missing', async () => {
      carsRepository.adminUpdate.mockResolvedValue(null);

      await expect(
        service.adminUpdate(carId, adminUpdateCarDto),
      ).rejects.toThrow(new NotFoundException('Car not found'));
    });

    it('does not look up the car or an image when brand and model stay', async () => {
      carsRepository.adminUpdate.mockResolvedValue(car);

      await service.adminUpdate(carId, adminUpdateCarDto);

      expect(carsRepository.findById).not.toHaveBeenCalled();
      expect(carModelImagesService.getImageFor).not.toHaveBeenCalled();
    });

    it("switches to the new brand's image, keeping the car's model", async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.adminUpdate.mockResolvedValue(car);

      await service.adminUpdate(carId, { brand: 'Lexus' });

      expect(carModelImagesService.getImageFor).toHaveBeenCalledWith(
        'Lexus',
        'Camry',
      );
      expect(carsRepository.adminUpdate).toHaveBeenCalledWith(carId, {
        brand: 'Lexus',
        image: modelImage,
      });
    });

    it('rejects a brand change for a missing car before any image work', async () => {
      carsRepository.findById.mockResolvedValue(null);

      await expect(
        service.adminUpdate(carId, { brand: 'Lexus' }),
      ).rejects.toThrow(new NotFoundException('Car not found'));
      expect(carModelImagesService.getImageFor).not.toHaveBeenCalled();
    });
  });

  describe('adminRemove', () => {
    it('removes any car and its dependents in one transaction', async () => {
      carsRepository.remove.mockResolvedValue(car);

      await expect(service.adminRemove(carId)).resolves.toBe(car);
      expect(carsRepository.remove).toHaveBeenCalledWith(carId, session);
      expect(carOwnershipsService.removeCarDependents).toHaveBeenCalledWith(
        carId,
        session,
      );
    });

    it('rejects when the car is missing', async () => {
      carsRepository.remove.mockResolvedValue(null);

      await expect(service.adminRemove(carId)).rejects.toThrow(
        new NotFoundException('Car not found'),
      );
      expect(carOwnershipsService.removeCarDependents).not.toHaveBeenCalled();
    });
  });

  describe('duplicate unique fields become 409', () => {
    const duplicateOn = (field: string) =>
      Object.assign(new Error('E11000'), {
        code: 11000,
        keyPattern: { [field]: 1 },
      });

    it.each([
      ['licensePlate', LICENSE_PLATE_TAKEN],
      ['nfcId', NFC_ID_TAKEN],
      ['gpsId', GPS_ID_TAKEN],
    ])('on create, naming %s', async (field, message) => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.create.mockRejectedValue(duplicateOn(field));

      await expect(service.create(createCarDto)).rejects.toThrow(
        new ConflictException(message),
      );
    });

    it('on a user update', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.updateOwned.mockRejectedValue(duplicateOn('licensePlate'));

      await expect(
        service.updateOwned(carId, ownerId, { licensePlate: 'XYZ1' }),
      ).rejects.toThrow(new ConflictException(LICENSE_PLATE_TAKEN));
    });

    it('on an admin update', async () => {
      carsRepository.adminUpdate.mockRejectedValue(duplicateOn('nfcId'));

      await expect(
        service.adminUpdate(carId, { nfcId: 'tag-1' }),
      ).rejects.toThrow(new ConflictException(NFC_ID_TAKEN));
    });

    it('rethrows other errors unchanged', async () => {
      carsRepository.adminUpdate.mockRejectedValue(new Error('db down'));

      await expect(
        service.adminUpdate(carId, { nfcId: 'tag-1' }),
      ).rejects.toThrow('db down');
    });
  });

  describe('findViewableByNfcId', () => {
    beforeEach(() => {
      carsRepository.findActiveByNfcId.mockResolvedValue(car);
    });

    it('returns the car to a driver of it', async () => {
      await expect(
        service.findViewableByNfcId('tag-1', driverId),
      ).resolves.toBe(car);
      // B-10: tag ids are looked up upper-case.
      expect(carsRepository.findActiveByNfcId).toHaveBeenCalledWith('TAG-1');
    });

    it('hides the car from anyone else', async () => {
      await expect(
        service.findViewableByNfcId('tag-1', strangerId),
      ).rejects.toThrow(new NotFoundException('Car not found'));
    });

    it('rejects an unknown or inactive tag', async () => {
      carsRepository.findActiveByNfcId.mockResolvedValue(null);

      await expect(
        service.findViewableByNfcId('tag-1', ownerId),
      ).rejects.toThrow(new NotFoundException('Car not found'));
    });
  });

  describe('findActiveByNfcId (B-09, B-10)', () => {
    it('trims and upper-cases the tag id before the lookup', async () => {
      carsRepository.findActiveByNfcId = jest.fn().mockResolvedValue(car);
      await service.findActiveByNfcId('  04a2b3c4  ');
      expect(carsRepository.findActiveByNfcId).toHaveBeenCalledWith('04A2B3C4');
    });

    it('a missing car is 404 FUEL_CAR_NOT_FOUND', async () => {
      carsRepository.findActiveByNfcId = jest.fn().mockResolvedValue(null);
      const err = await service.findActiveByNfcId('X').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).getResponse()).toMatchObject({
        error: 'FUEL_CAR_NOT_FOUND',
        message: 'Car not found',
      });
    });
  });

  describe('B-17 ownership category', () => {
    it('is an enum and defaults to private', () => {
      const path = CarSchema.path('ownershipCategory') as unknown as {
        options: { enum: unknown; default: unknown };
      };
      expect(path.options.enum).toEqual(OwnershipCategory);
      expect(path.options.default).toBe(OwnershipCategory.PRIVATE);
    });

    it('the create DTO rejects an unknown category', async () => {
      const dto = plainToInstance(CreateCarDto, {
        ...createCarDto,
        licensePlate: 'ABJ1234',
        ownershipCategory: 'company',
      });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toContain('ownershipCategory');
    });

    it('the create DTO accepts a known category and none', async () => {
      for (const ownershipCategory of [OwnershipCategory.FAMILY, undefined]) {
        const dto = plainToInstance(CreateCarDto, {
          ...createCarDto,
          licensePlate: 'ABJ1234',
          ownershipCategory,
        });
        expect(await validate(dto)).toHaveLength(0);
      }
    });
  });

  describe('B-18 plate and tank', () => {
    const duplicate = Object.assign(new Error('E11000'), {
      code: 11000,
      keyPattern: { plateKey: 1 },
    });

    it('a duplicate plate on create is 409 FUEL_PLATE_TAKEN', async () => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.create.mockRejectedValue(duplicate);

      const err = await service.create(createCarDto).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error: 'FUEL_PLATE_TAKEN',
      });
    });

    it('a duplicate plate on update is 409 FUEL_PLATE_TAKEN', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.updateOwned.mockRejectedValue(duplicate);

      const err = await service
        .updateOwned(carId, ownerId, { licensePlate: 'ABJ1234' })
        .catch((e: unknown) => e);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error: 'FUEL_PLATE_TAKEN',
      });
    });

    it('other database errors pass through', async () => {
      usersService.exists.mockResolvedValue(true);
      const boom = new Error('connection lost');
      carsRepository.create.mockRejectedValue(boom);

      await expect(service.create(createCarDto)).rejects.toBe(boom);
    });

    it('a duplicate on another unique field is 409 FUEL_DEVICE_TAKEN, not a plate error', async () => {
      const other = Object.assign(new Error('E11000'), {
        code: 11000,
        keyPattern: { nfcId: 1 },
      });
      carsRepository.adminUpdate.mockRejectedValue(other);

      const err = await service
        .adminUpdate(carId, { nfcId: 'X' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error: 'FUEL_DEVICE_TAKEN',
        message: NFC_ID_TAKEN,
      });
    });

    it('tankCapacity below 1 is a validation error', async () => {
      for (const tankCapacity of [0, 0.5, -3]) {
        const dto = plainToInstance(CreateCarDto, {
          ...createCarDto,
          licensePlate: 'ABJ1234',
          tankCapacity,
        });
        const errors = await validate(dto);
        expect(errors.map((e) => e.property)).toContain('tankCapacity');
      }
      const ok = plainToInstance(CreateCarDto, {
        ...createCarDto,
        licensePlate: 'ABJ1234',
        tankCapacity: 1,
      });
      expect(await validate(ok)).toHaveLength(0);
    });

    it('the schema also enforces a tank of at least 1', () => {
      const path = CarSchema.path('tankCapacity') as unknown as {
        options: { min: number };
      };
      expect(path.options.min).toBe(1);
    });
  });

  describe('B-18 delete', () => {
    it('is refused with 409 FUEL_CAR_SESSION_ACTIVE during an open session', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.hasOpenSession.mockResolvedValue(true);

      const err = await service
        .removeOwned(carId, ownerId)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error: 'FUEL_CAR_SESSION_ACTIVE',
      });
      expect(carsRepository.removeOwned).not.toHaveBeenCalled();
    });

    it('only counts sessions not idle past the TTL', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.removeOwned.mockResolvedValue(car);
      await service.removeOwned(carId, ownerId);

      const [, notIdleSince] = carsRepository.hasOpenSession.mock.calls[0] as [
        string,
        Date,
      ];
      expect(notIdleSince.getTime()).toBeLessThan(Date.now());
    });

    it('removeAllOwned removes every car except one with an open session', async () => {
      const busyId = '507f1f77bcf86cd799439099';
      carsRepository.findIdsByOwnerId.mockResolvedValue([busyId, carId]);
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.removeOwned.mockResolvedValue(car);
      carsRepository.hasOpenSession.mockImplementation((id: string) =>
        Promise.resolve(id === busyId),
      );

      await expect(service.removeAllOwned(ownerId)).resolves.toEqual({
        left: 1,
      });
      expect(carsRepository.removeOwned).toHaveBeenCalledTimes(1);
      expect(carsRepository.removeOwned).toHaveBeenCalledWith(
        carId,
        ownerId,
        session,
      );
      expect(carOwnershipsService.removeCarDependents).toHaveBeenCalledWith(
        carId,
        session,
      );
    });
  });

  describe('B-05 driving', () => {
    it("asks the repository for the user's cars", async () => {
      carsRepository.findDriving.mockResolvedValue([car]);
      await expect(service.findDriving(ownerId)).resolves.toEqual([car]);
      expect(carsRepository.findDriving).toHaveBeenCalledWith(ownerId);
    });
  });

  describe('B-07 removeDriver', () => {
    const otherDriverId = '507f191e810c19729de860ea';
    const withDriver = { ...car, drivers: [new Types.ObjectId(otherDriverId)] };

    it('404s when the user is not a driver of the car', async () => {
      carsRepository.findById.mockResolvedValue({ ...car, drivers: [] });
      await expect(
        service.removeDriver(carId, ownerId, otherDriverId),
      ).rejects.toThrow(NotFoundException);
      expect(carsRepository.removeDriver).not.toHaveBeenCalled();
    });

    it('removes the owner link too when no other car of the owner is driven', async () => {
      carsRepository.findById.mockResolvedValue(withDriver);
      carsRepository.removeDriver.mockResolvedValue({ ...car, drivers: [] });
      carsRepository.countDrivenByOwner.mockResolvedValue(0);

      await service.removeDriver(carId, ownerId, otherDriverId);

      expect(carsRepository.removeDriver).toHaveBeenCalledWith(
        carId,
        ownerId,
        otherDriverId,
      );
      expect(ownerDriversService.removeDriver).toHaveBeenCalledWith(
        ownerId,
        otherDriverId,
      );
    });

    it('keeps the owner link while the driver drives another car', async () => {
      carsRepository.findById.mockResolvedValue(withDriver);
      carsRepository.removeDriver.mockResolvedValue({ ...car, drivers: [] });
      carsRepository.countDrivenByOwner.mockResolvedValue(1);

      await service.removeDriver(carId, ownerId, otherDriverId);

      expect(ownerDriversService.removeDriver).not.toHaveBeenCalled();
    });

    it('ignores a missing owner-drivers list', async () => {
      carsRepository.findById.mockResolvedValue(withDriver);
      carsRepository.removeDriver.mockResolvedValue({ ...car, drivers: [] });
      carsRepository.countDrivenByOwner.mockResolvedValue(0);
      ownerDriversService.removeDriver.mockRejectedValue(
        new NotFoundException('none'),
      );
      await expect(
        service.removeDriver(carId, ownerId, otherDriverId),
      ).resolves.toBeDefined();
    });
  });
  describe('B-26 owner pairs the tag', () => {
    const validate$ = (plain: Record<string, unknown>) =>
      validate(plainToInstance(CreateCarDto, { ...createCarDto, ...plain }));

    it('the create DTO accepts a car without a tag', async () => {
      expect(await validate$({})).toHaveLength(0);
    });

    it('the create DTO trims and upper-cases the tag UID', async () => {
      const dto = plainToInstance(CreateCarDto, {
        ...createCarDto,
        nfcId: '  04a2b3c4d5e6f7 ',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.nfcId).toBe('04A2B3C4D5E6F7');
    });

    it.each([
      ['empty', ''],
      ['a space inside', '04 A2'],
      ['a character outside the pattern', '04A2#'],
      ['more than 64 characters', 'A'.repeat(65)],
      ['not a string', 1234],
    ])('the create DTO rejects a tag with %s', async (_, nfcId) => {
      const errors = await validate$({ nfcId });
      expect(errors.map((e) => e.property)).toContain('nfcId');
    });

    it('a tag on another car is 409 FUEL_DEVICE_TAKEN on create', async () => {
      usersService.exists.mockResolvedValue(true);
      carsRepository.create.mockRejectedValue(
        Object.assign(new Error('E11000'), {
          code: 11000,
          keyPattern: { nfcId: 1 },
        }),
      );

      const err = await service
        .create({ ...createCarDto, nfcId: '04A2B3C4D5E6F7' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error: 'FUEL_DEVICE_TAKEN',
        message: NFC_ID_TAKEN,
      });
    });

    it('a tag on another car is 409 FUEL_DEVICE_TAKEN on a user update', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.updateOwned.mockRejectedValue(
        Object.assign(new Error('E11000'), {
          code: 11000,
          keyPattern: { nfcId: 1 },
        }),
      );

      await expect(
        service.updateOwned(carId, ownerId, { nfcId: '04A2B3C4D5E6F7' }),
      ).rejects.toThrow(new ConflictException(NFC_ID_TAKEN));
    });

    it('the main owner pairs a tag through a user update, without an image lookup', async () => {
      carsRepository.findById.mockResolvedValue(car);
      carsRepository.updateOwned.mockResolvedValue(car);

      await service.updateOwned(carId, ownerId, { nfcId: '04A2B3C4D5E6F7' });

      expect(carModelImagesService.getImageFor).not.toHaveBeenCalled();
      expect(carsRepository.updateOwned).toHaveBeenCalledWith(carId, ownerId, {
        nfcId: '04A2B3C4D5E6F7',
      });
    });
  });

  describe('B-26 unpairTag', () => {
    beforeEach(() => {
      carsRepository.findById.mockResolvedValue(car);
    });

    it('unpairs the tag for the main owner', async () => {
      carsRepository.unpairTagOwned.mockResolvedValue(car);

      await expect(service.unpairTag(carId, ownerId)).resolves.toBe(car);
      expect(carsRepository.unpairTagOwned).toHaveBeenCalledWith(
        carId,
        ownerId,
      );
    });

    it('forbids a driver', async () => {
      await expect(service.unpairTag(carId, driverId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(carsRepository.unpairTagOwned).not.toHaveBeenCalled();
    });

    it('forbids a co-owner', async () => {
      carOwnershipsService.hasOwnership.mockResolvedValue(true);

      await expect(service.unpairTag(carId, strangerId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(carsRepository.unpairTagOwned).not.toHaveBeenCalled();
    });

    it('hides the car from anyone else', async () => {
      await expect(service.unpairTag(carId, strangerId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('hides a deleted car', async () => {
      carsRepository.findById.mockResolvedValue({ ...car, deletedAt: now });

      await expect(service.unpairTag(carId, ownerId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('is 403 when the car was transferred between the check and the write', async () => {
      carsRepository.unpairTagOwned.mockResolvedValue(null);

      await expect(service.unpairTag(carId, ownerId)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });
});
