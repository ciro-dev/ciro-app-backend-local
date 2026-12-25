import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { CarOwnershipsController } from './car-ownerships.controller';
import { CarOwnershipsService } from './car-ownerships.service';
import { CreateCarOwnershipDto } from './dto/create-car-ownership.dto';
import { UpdateCarOwnershipDto } from './dto/update-car-ownership.dto';
import { CarOwnership } from './schema/car-ownership.schema';
import { CarOwnershipMapper } from './mapper/car-ownership.mapper';
import { CarTransferRequestsService } from './transfer-requests/car-transfer-requests.service';
import { CarTransferRequestMapper } from './transfer-requests/mapper/car-transfer-request.mapper';
import { CarTransferStatus } from './transfer-requests/enum/car-transfer-status.enum';
import { CarTransferRequestLean } from './transfer-requests/schemas/car-transfer-request.schema';

describe('CarOwnershipsController', () => {
  let controller: CarOwnershipsController;
  let carOwnershipsService: {
    create: jest.Mock;
    findPageByOwnerId: jest.Mock;
    updateOwned: jest.Mock;
    remove: jest.Mock;
    removeOwned: jest.Mock;
  };
  let transferRequestsService: {
    create: jest.Mock;
    findSentPage: jest.Mock;
    findReceivedPage: jest.Mock;
    acceptTransfer: jest.Mock;
    rejectTransfer: jest.Mock;
    cancelTransfer: jest.Mock;
    adminTransfer: jest.Mock;
  };

  const ownerId = '507f1f77bcf86cd799439011';
  const newOwnerId = '507f1f77bcf86cd799439099';
  const carId = '507f191e810c19729de860ea';
  const req = { user: { userId: ownerId } };
  const ownershipId = new Types.ObjectId('507f1f77bcf86cd799439013');
  const now = new Date('2026-01-01T00:00:00.000Z');
  const ownership: CarOwnership = {
    _id: ownershipId,
    owner: new Types.ObjectId(ownerId),
    car: new Types.ObjectId(carId),
    category: 'private',
    createdAt: now,
    updatedAt: now,
  };
  const createDto: CreateCarOwnershipDto = {
    owner: ownerId,
    car: carId,
    category: 'private',
  };
  const transferRequest: CarTransferRequestLean = {
    _id: new Types.ObjectId('507f1f77bcf86cd799439031'),
    car: new Types.ObjectId(carId),
    fromOwner: new Types.ObjectId(ownerId),
    toOwner: new Types.ObjectId(newOwnerId),
    keepDrivers: false,
    status: CarTransferStatus.PENDING,
    expiresAt: new Date('2999-01-01T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
  };
  const transferDto = CarTransferRequestMapper.toResponseDto(transferRequest);

  beforeEach(async () => {
    carOwnershipsService = {
      create: jest.fn(),
      findPageByOwnerId: jest.fn(),
      updateOwned: jest.fn(),
      remove: jest.fn(),
      removeOwned: jest.fn(),
    };
    transferRequestsService = {
      create: jest.fn(),
      findSentPage: jest.fn(),
      findReceivedPage: jest.fn(),
      acceptTransfer: jest.fn(),
      rejectTransfer: jest.fn(),
      cancelTransfer: jest.fn(),
      adminTransfer: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CarOwnershipsController],
      providers: [
        { provide: CarOwnershipsService, useValue: carOwnershipsService },
        {
          provide: CarTransferRequestsService,
          useValue: transferRequestsService,
        },
        // AdminKeyGuard on the admin routes is instantiated with the module.
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: {} },
      ],
    }).compile();

    controller = module.get<CarOwnershipsController>(CarOwnershipsController);
  });

  it('creates an ownership', async () => {
    carOwnershipsService.create.mockResolvedValue(ownership);

    await expect(controller.create(createDto)).resolves.toEqual(
      CarOwnershipMapper.toResponseDto(ownership),
    );
    expect(carOwnershipsService.create).toHaveBeenCalledWith(createDto);
  });

  describe('lists', () => {
    const query = { limit: 10 };
    const page = { items: [ownership], nextCursor: 'next' };
    const expectedPage = {
      items: [CarOwnershipMapper.toResponseDto(ownership)],
      nextCursor: 'next',
    };

    it('lists a page of ownerships by owner', async () => {
      carOwnershipsService.findPageByOwnerId.mockResolvedValue(page);

      await expect(
        controller.findAllByOwnerId(ownerId, query),
      ).resolves.toEqual(expectedPage);
      expect(carOwnershipsService.findPageByOwnerId).toHaveBeenCalledWith(
        ownerId,
        query,
      );
    });

    it("lists a page of the signed-in user's ownerships", async () => {
      carOwnershipsService.findPageByOwnerId.mockResolvedValue(page);

      await expect(controller.findMine(req, query)).resolves.toEqual(
        expectedPage,
      );
      expect(carOwnershipsService.findPageByOwnerId).toHaveBeenCalledWith(
        ownerId,
        query,
      );
    });
  });

  it("updates the signed-in user's ownership", async () => {
    const id = 'ownership-id';
    const updateDto: UpdateCarOwnershipDto = {
      category: 'Weekend car',
    };
    carOwnershipsService.updateOwned.mockResolvedValue(ownership);

    await expect(controller.update(req, id, updateDto)).resolves.toEqual(
      CarOwnershipMapper.toResponseDto(ownership),
    );
    expect(carOwnershipsService.updateOwned).toHaveBeenCalledWith(
      id,
      ownerId,
      updateDto,
    );
  });

  it("removes the signed-in user's ownership", async () => {
    carOwnershipsService.removeOwned.mockResolvedValue(ownership);

    await expect(controller.removeMine(req, 'ownership-id')).resolves.toEqual(
      CarOwnershipMapper.toResponseDto(ownership),
    );
    expect(carOwnershipsService.removeOwned).toHaveBeenCalledWith(
      'ownership-id',
      ownerId,
    );
  });

  it('removes an ownership', async () => {
    const id = 'ownership-id';
    carOwnershipsService.remove.mockResolvedValue(ownership);

    await expect(controller.remove(id)).resolves.toEqual(
      CarOwnershipMapper.toResponseDto(ownership),
    );
    expect(carOwnershipsService.remove).toHaveBeenCalledWith(id);
  });

  describe('transfers', () => {
    const body = { newOwner: newOwnerId, keepDrivers: true };

    it('sends a transfer request', async () => {
      transferRequestsService.create.mockResolvedValue(transferRequest);

      await expect(controller.transfer(req, carId, body)).resolves.toEqual(
        transferDto,
      );
      expect(transferRequestsService.create).toHaveBeenCalledWith(
        carId,
        ownerId,
        body,
      );
    });

    it('lists sent and received requests as pages', async () => {
      const page = { items: [transferRequest], nextCursor: null };
      const expectedPage = { items: [transferDto], nextCursor: null };
      transferRequestsService.findSentPage.mockResolvedValue(page);
      transferRequestsService.findReceivedPage.mockResolvedValue(page);

      await expect(controller.findSentTransfers(req, {})).resolves.toEqual(
        expectedPage,
      );
      await expect(controller.findReceivedTransfers(req, {})).resolves.toEqual(
        expectedPage,
      );
      expect(transferRequestsService.findSentPage).toHaveBeenCalledWith(
        ownerId,
        {},
      );
      expect(transferRequestsService.findReceivedPage).toHaveBeenCalledWith(
        ownerId,
        {},
      );
    });

    it.each(['acceptTransfer', 'rejectTransfer', 'cancelTransfer'] as const)(
      '%s answers with the request',
      async (method) => {
        transferRequestsService[method].mockResolvedValue(transferRequest);

        await expect(controller[method](req, 'request-id')).resolves.toEqual(
          transferDto,
        );
        expect(transferRequestsService[method]).toHaveBeenCalledWith(
          'request-id',
          ownerId,
        );
      },
    );

    it('lets an admin force a transfer', async () => {
      transferRequestsService.adminTransfer.mockResolvedValue(ownership);

      await expect(controller.adminTransfer(carId, body)).resolves.toEqual(
        CarOwnershipMapper.toResponseDto(ownership),
      );
      expect(transferRequestsService.adminTransfer).toHaveBeenCalledWith(
        carId,
        body,
      );
    });
  });
});
