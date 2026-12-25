jest.mock('@nestjs/mapped-types', () => ({
  PartialType: (Base: new () => object) => class extends Base {},
  OmitType: (Base: new () => object) => class extends Base {},
}));

import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { CarsController } from './cars.controller';
import { CarsService } from './cars.service';
import { CreateCarDto } from './dto/create-car.dto';
import { CreateMyCarDto } from './dto/create-my-car.dto';
import { UpdateCarDto } from './dto/update-car.dto';
import { AdminUpdateCarDto } from './dto/admin-update-car.dto';
import { VehicleCategory } from './enum/vehicle-category.enum';
import { OwnershipCategory } from './enum/ownership-category.enum';
import { Car } from './schemas/car.schema';
import { FuelTypes } from '../fuel-prices/enum/fuel-types-enum';
import { CarMapper } from './mapper/car.mapper';

describe('CarsController', () => {
  let controller: CarsController;
  let carsService: {
    create: jest.Mock;
    findPageByOwnerId: jest.Mock;
    adminFindPageByOwnerId: jest.Mock;
    findPageByDriverId: jest.Mock;
    findViewable: jest.Mock;
    findViewableByNfcId: jest.Mock;
    updateOwned: jest.Mock;
    removeOwned: jest.Mock;
    removeDriver: jest.Mock;
    adminUpdate: jest.Mock;
    adminRemove: jest.Mock;
    unpairTag: jest.Mock;
    findDriving: jest.Mock;
  };

  const ownerId = '507f1f77bcf86cd799439011';
  const req = { user: { userId: ownerId } };
  const carId = new Types.ObjectId('507f1f77bcf86cd799439012');
  const now = new Date('2026-01-01T00:00:00.000Z');
  const car: Car = {
    _id: carId,
    model: 'Camry',
    brand: 'Toyota',
    licensePlate: 'ABC1234',
    vehicleCategory: VehicleCategory.SEDAN,
    fuelType: FuelTypes.GASOLINE_91,
    lifeTimeKilometers: 12000,
    tankCapacity: 60,
    ownershipCategory: OwnershipCategory.PRIVATE,
    image: 'https://example.com/car.jpg',
    isActive: true,
    owner: new Types.ObjectId(ownerId),
    drivers: [],
    isGpsEnabled: false,
    createdAt: now,
    updatedAt: now,
  };
  const createMyCarDto: CreateMyCarDto = {
    model: car.model,
    brand: car.brand,
    licensePlate: car.licensePlate,
    vehicleCategory: car.vehicleCategory,
    fuelType: car.fuelType,
    lifeTimeKilometers: car.lifeTimeKilometers,
    isActive: true,
    tankCapacity: car.tankCapacity,
  };
  const createCarDto: CreateCarDto = { ...createMyCarDto, owner: ownerId };
  const query = { limit: 10 };
  const page = { items: [car], nextCursor: 'next' };
  const expectedPage = {
    items: [CarMapper.toResponseDto(car)],
    nextCursor: 'next',
  };

  beforeEach(async () => {
    carsService = {
      create: jest.fn(),
      findPageByOwnerId: jest.fn(),
      adminFindPageByOwnerId: jest.fn(),
      findPageByDriverId: jest.fn(),
      findViewable: jest.fn(),
      findViewableByNfcId: jest.fn(),
      updateOwned: jest.fn(),
      removeOwned: jest.fn(),
      removeDriver: jest.fn(),
      adminUpdate: jest.fn(),
      adminRemove: jest.fn(),
      unpairTag: jest.fn(),
      findDriving: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CarsController],
      providers: [
        { provide: CarsService, useValue: carsService },
        // AdminKeyGuard on the admin routes is instantiated with the module.
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: {} },
      ],
    }).compile();

    controller = module.get<CarsController>(CarsController);
  });

  it('creates a car owned by the caller', async () => {
    carsService.create.mockResolvedValue(car);

    await expect(controller.create(req, createMyCarDto)).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.create).toHaveBeenCalledWith(createCarDto);
  });

  it("lists the caller's cars as a page", async () => {
    carsService.findPageByOwnerId.mockResolvedValue(page);

    await expect(controller.findMine(req, query)).resolves.toEqual(
      expectedPage,
    );
    expect(carsService.findPageByOwnerId).toHaveBeenCalledWith(ownerId, query);
  });

  it('lists the cars the caller drives as a page', async () => {
    carsService.findPageByDriverId.mockResolvedValue(page);

    await expect(controller.findDriving(req, query)).resolves.toEqual(
      expectedPage,
    );
    expect(carsService.findPageByDriverId).toHaveBeenCalledWith(ownerId, query);
  });

  it('hides device ids and other drivers from a non-owner viewer', async () => {
    const driverReq = { user: { userId: '507f1f77bcf86cd799439021' } };
    carsService.findViewable.mockResolvedValue({
      ...car,
      nfcId: 'tag-1',
      gpsId: 'gps-1',
      drivers: [new Types.ObjectId('507f1f77bcf86cd799439021')],
    });

    const dto = await controller.findById(driverReq, 'car-id');

    expect(dto).not.toHaveProperty('nfcId');
    expect(dto).not.toHaveProperty('gpsId');
    expect(dto).not.toHaveProperty('driverIds');
    expect(dto).toMatchObject({ id: carId.toHexString(), ownerId });
  });

  it('resolves a QR code for a caller on the car', async () => {
    carsService.findViewableByNfcId.mockResolvedValue(car);

    await expect(
      controller.findCarByQrCode(req, { qrCode: 'tag-1' }),
    ).resolves.toEqual(CarMapper.toCarSummaryResponseDto(car));
    expect(carsService.findViewableByNfcId).toHaveBeenCalledWith(
      'tag-1',
      ownerId,
    );
  });

  it('gets a car the caller can view', async () => {
    carsService.findViewable.mockResolvedValue(car);

    await expect(controller.findById(req, 'car-id')).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.findViewable).toHaveBeenCalledWith('car-id', ownerId);
  });

  it("updates the caller's car", async () => {
    const updateCarDto: UpdateCarDto = { model: 'Corolla' };
    carsService.updateOwned.mockResolvedValue(car);

    await expect(
      controller.update(req, 'car-id', updateCarDto),
    ).resolves.toEqual(CarMapper.toResponseDto(car));
    expect(carsService.updateOwned).toHaveBeenCalledWith(
      'car-id',
      ownerId,
      updateCarDto,
    );
  });

  it('never sends the tag or tracker id to a driver on /cars/driving (G-38)', async () => {
    carsService.findDriving.mockResolvedValue([
      { ...car, nfcId: '04A2B3C4D5E6F7', gpsId: 'G-1' },
    ]);

    const [driven] = await controller.findDrivingWithOwner(req);

    expect(driven).not.toHaveProperty('nfcId');
    expect(driven).not.toHaveProperty('gpsId');
    expect(driven.id).toBe(carId.toHexString());
  });

  it("unpairs the tag of the caller's car (B-26)", async () => {
    carsService.unpairTag.mockResolvedValue(car);

    await expect(controller.unpairTag(req, 'car-id')).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.unpairTag).toHaveBeenCalledWith('car-id', ownerId);
  });

  it('creates a car with the tag the owner scanned (B-26)', async () => {
    carsService.create.mockResolvedValue({ ...car, nfcId: '04A2B3C4D5E6F7' });
    const withTag = { ...createMyCarDto, nfcId: '04A2B3C4D5E6F7' };

    const res = await controller.create(req, withTag);

    expect(carsService.create).toHaveBeenCalledWith({
      ...withTag,
      owner: ownerId,
    });
    expect(res.nfcId).toBe('04A2B3C4D5E6F7');
  });

  it("removes a driver from the caller's car", async () => {
    carsService.removeDriver.mockResolvedValue(car);

    await expect(
      controller.removeDriver(req, 'car-id', 'driver-id'),
    ).resolves.toEqual(CarMapper.toResponseDto(car));
    expect(carsService.removeDriver).toHaveBeenCalledWith(
      'car-id',
      ownerId,
      'driver-id',
    );
  });

  it("removes the caller's car", async () => {
    carsService.removeOwned.mockResolvedValue(car);

    await expect(controller.remove(req, 'car-id')).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.removeOwned).toHaveBeenCalledWith('car-id', ownerId);
  });

  it('admin-creates a car for any owner', async () => {
    carsService.create.mockResolvedValue(car);

    await expect(controller.adminCreate(createCarDto)).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.create).toHaveBeenCalledWith(createCarDto);
  });

  it('admin-lists cars by owner as a page', async () => {
    carsService.adminFindPageByOwnerId.mockResolvedValue(page);

    await expect(
      controller.adminFindAllByOwnerId(ownerId, query),
    ).resolves.toEqual(expectedPage);
    expect(carsService.adminFindPageByOwnerId).toHaveBeenCalledWith(
      ownerId,
      query,
    );
  });

  it('admin-updates a car', async () => {
    const adminUpdateCarDto: AdminUpdateCarDto = { isGpsEnabled: true };
    carsService.adminUpdate.mockResolvedValue(car);

    await expect(
      controller.adminUpdate('car-id', adminUpdateCarDto),
    ).resolves.toEqual(CarMapper.toResponseDto(car));
    expect(carsService.adminUpdate).toHaveBeenCalledWith(
      'car-id',
      adminUpdateCarDto,
    );
  });

  it('admin-removes a car', async () => {
    carsService.adminRemove.mockResolvedValue(car);

    await expect(controller.adminRemove('car-id')).resolves.toEqual(
      CarMapper.toResponseDto(car),
    );
    expect(carsService.adminRemove).toHaveBeenCalledWith('car-id');
  });
});
