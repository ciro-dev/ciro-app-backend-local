import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { CreateOwnerDriversDto } from './dto/create-owner-drivers.dto';
import { OwnerDriversMapper } from './mapper/owner-drivers.mapper';
import { OwnerDriversController } from './owner-drivers.controller';
import { OwnerDriversService } from './owner-drivers.service';
import { OwnerDrivers } from './schemas/owner-drivers.schema';

describe('OwnerDriversController', () => {
  let controller: OwnerDriversController;
  let ownerDriversService: {
    create: jest.Mock;
    findPage: jest.Mock;
    findOne: jest.Mock;
    findByOwnerId: jest.Mock;
    addDriver: jest.Mock;
    removeDriver: jest.Mock;
    remove: jest.Mock;
    findDriverIds: jest.Mock;
    findOwnerIds: jest.Mock;
  };

  const id = '507f1f77bcf86cd799439099';
  const ownerId = '507f1f77bcf86cd799439011';
  const driverId = '507f191e810c19729de860ea';
  const now = new Date('2026-01-01T00:00:00.000Z');
  const ownerDrivers: OwnerDrivers = {
    _id: new Types.ObjectId(id),
    owner: new Types.ObjectId(ownerId),
    drivers: [new Types.ObjectId(driverId)],
    createdAt: now,
    updatedAt: now,
  };
  const expectedResponse = {
    id,
    ownerId,
    driverIds: [driverId],
    createdAt: now,
    updatedAt: now,
  };

  beforeEach(async () => {
    ownerDriversService = {
      create: jest.fn().mockResolvedValue(ownerDrivers),
      findPage: jest
        .fn()
        .mockResolvedValue({ items: [ownerDrivers], nextCursor: 'next' }),
      findOne: jest.fn().mockResolvedValue(ownerDrivers),
      findByOwnerId: jest.fn().mockResolvedValue(ownerDrivers),
      addDriver: jest.fn().mockResolvedValue(ownerDrivers),
      removeDriver: jest.fn().mockResolvedValue(ownerDrivers),
      remove: jest.fn().mockResolvedValue(ownerDrivers),
      findDriverIds: jest.fn().mockResolvedValue([driverId]),
      findOwnerIds: jest.fn().mockResolvedValue([ownerId]),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OwnerDriversController],
      providers: [
        { provide: OwnerDriversService, useValue: ownerDriversService },
        // AdminKeyGuard on the admin routes is instantiated with the module.
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: {} },
      ],
    }).compile();

    controller = module.get<OwnerDriversController>(OwnerDriversController);
  });

  it('maps an entity to the response shape', () => {
    expect(OwnerDriversMapper.toResponseDto(ownerDrivers)).toEqual(
      expectedResponse,
    );
  });

  it('creates a list', async () => {
    const createDto: CreateOwnerDriversDto = {
      owner: ownerId,
      drivers: [driverId],
    };

    await expect(controller.create(createDto)).resolves.toEqual(
      expectedResponse,
    );
    expect(ownerDriversService.create).toHaveBeenCalledWith(createDto);
  });

  it('lists a page', async () => {
    const query = { limit: 10 };

    await expect(controller.findAll(query)).resolves.toEqual({
      items: [expectedResponse],
      nextCursor: 'next',
    });
    expect(ownerDriversService.findPage).toHaveBeenCalledWith(query);
  });

  it('gets by owner id', async () => {
    await expect(controller.findByOwnerId(ownerId)).resolves.toEqual(
      expectedResponse,
    );
    expect(ownerDriversService.findByOwnerId).toHaveBeenCalledWith(ownerId);
  });

  it('gets by id', async () => {
    await expect(controller.findOne(id)).resolves.toEqual(expectedResponse);
    expect(ownerDriversService.findOne).toHaveBeenCalledWith(id);
  });

  it('adds a driver', async () => {
    await expect(
      controller.addDriver(ownerId, { driver: driverId }),
    ).resolves.toEqual(expectedResponse);
    expect(ownerDriversService.addDriver).toHaveBeenCalledWith(
      ownerId,
      driverId,
    );
  });

  it('removes a driver', async () => {
    await expect(controller.removeDriver(ownerId, driverId)).resolves.toEqual(
      expectedResponse,
    );
    expect(ownerDriversService.removeDriver).toHaveBeenCalledWith(
      ownerId,
      driverId,
    );
  });

  it('removes a list', async () => {
    await expect(controller.remove(id)).resolves.toEqual(expectedResponse);
    expect(ownerDriversService.remove).toHaveBeenCalledWith(id);
  });

  describe('as the signed-in user', () => {
    const req = { user: { userId: ownerId } };

    it("lists the caller's drivers", async () => {
      await expect(controller.findMyDrivers(req)).resolves.toEqual({
        driverIds: [driverId],
      });
      expect(ownerDriversService.findDriverIds).toHaveBeenCalledWith(ownerId);
    });

    it('lists the owners the caller drives for', async () => {
      await expect(controller.findMyOwners(req)).resolves.toEqual({
        ownerIds: [ownerId],
      });
      expect(ownerDriversService.findOwnerIds).toHaveBeenCalledWith(ownerId);
    });

    it("removes a driver from the caller's list", async () => {
      await expect(controller.removeMyDriver(req, driverId)).resolves.toEqual(
        expectedResponse,
      );
      expect(ownerDriversService.removeDriver).toHaveBeenCalledWith(
        ownerId,
        driverId,
      );
    });
  });
});
