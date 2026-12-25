import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { UsersService } from '../../users/users.service';
import { CarOwnershipsRepository } from './car-ownerships.repository';
import { CarOwnershipsService } from './car-ownerships.service';
import { CreateCarOwnershipDto } from './dto/create-car-ownership.dto';
import { UpdateCarOwnershipDto } from './dto/update-car-ownership.dto';
import { CarOwnershipLean } from './schema/car-ownership.schema';
import { CarTransferRequestsRepository } from './transfer-requests/car-transfer-requests.repository';
import {
  OWNERSHIP_ALREADY_EXISTS,
  OWNERSHIP_NOT_FOUND,
} from './consts/car-ownership.constants';

describe('CarOwnershipsService', () => {
  let service: CarOwnershipsService;
  let carOwnershipsRepository: {
    create: jest.Mock;
    findPageByOwnerId: jest.Mock;
    updateOwned: jest.Mock;
    delete: jest.Mock;
    findById: jest.Mock;
    findOwned: jest.Mock;
    countByCarId: jest.Mock;
    deleteAllByCarId: jest.Mock;
    deleteOpenInvitationsByCarId: jest.Mock;
    carExists: jest.Mock;
    lockCarAndFindOwnerId: jest.Mock;
    runInTransaction: jest.Mock;
    deleteCoOwnerships: jest.Mock;
    deleteOpenInvitationsOfUser: jest.Mock;
  };
  let transferRequestsRepository: {
    deletePendingForCar: jest.Mock;
    cancelPendingOfUser: jest.Mock;
    removeDriverEverywhere: jest.Mock;
  };
  const session = {};
  let usersService: { exists: jest.Mock };

  const ownerId = '507f1f77bcf86cd799439011';
  const createDto: CreateCarOwnershipDto = {
    owner: ownerId,
    car: '507f191e810c19729de860ea',
    category: 'private',
  };
  const now = new Date('2026-01-01T00:00:00.000Z');
  const ownership: CarOwnershipLean = {
    _id: new Types.ObjectId('507f1f77bcf86cd799439013'),
    owner: new Types.ObjectId(ownerId),
    car: new Types.ObjectId(createDto.car),
    category: createDto.category,
    createdAt: now,
    updatedAt: now,
  };

  beforeEach(async () => {
    carOwnershipsRepository = {
      create: jest.fn(),
      findPageByOwnerId: jest.fn(),
      updateOwned: jest.fn(),
      delete: jest.fn(),
      findById: jest.fn(),
      findOwned: jest.fn(),
      countByCarId: jest.fn(),
      deleteAllByCarId: jest.fn(),
      deleteOpenInvitationsByCarId: jest.fn(),
      carExists: jest.fn(),
      lockCarAndFindOwnerId: jest.fn(),
      runInTransaction: jest.fn((fn: (s: unknown) => unknown) => fn(session)),
      deleteCoOwnerships: jest.fn(),
      deleteOpenInvitationsOfUser: jest.fn(),
    };
    transferRequestsRepository = {
      deletePendingForCar: jest.fn(),
      cancelPendingOfUser: jest.fn(),
      removeDriverEverywhere: jest.fn(),
    };
    usersService = { exists: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CarOwnershipsService,
        {
          provide: CarOwnershipsRepository,
          useValue: carOwnershipsRepository,
        },
        {
          provide: CarTransferRequestsRepository,
          useValue: transferRequestsRepository,
        },
        { provide: UsersService, useValue: usersService },
      ],
    }).compile();

    service = module.get<CarOwnershipsService>(CarOwnershipsService);
  });

  describe('create', () => {
    it('creates an ownership when its owner and car exist', async () => {
      usersService.exists.mockResolvedValue(true);
      carOwnershipsRepository.carExists.mockResolvedValue(true);
      carOwnershipsRepository.create.mockResolvedValue(ownership);

      await expect(service.create(createDto)).resolves.toBe(ownership);
      expect(usersService.exists).toHaveBeenCalledWith(ownerId);
      expect(carOwnershipsRepository.create).toHaveBeenCalledWith(createDto);
    });

    it('rejects creation when its owner does not exist', async () => {
      usersService.exists.mockResolvedValue(false);

      await expect(service.create(createDto)).rejects.toThrow(
        new NotFoundException('Owner not found'),
      );
      expect(carOwnershipsRepository.create).not.toHaveBeenCalled();
    });

    it('rejects creation when its car does not exist', async () => {
      usersService.exists.mockResolvedValue(true);
      carOwnershipsRepository.carExists.mockResolvedValue(false);

      await expect(service.create(createDto)).rejects.toThrow(
        new NotFoundException('Car not found'),
      );
      expect(carOwnershipsRepository.create).not.toHaveBeenCalled();
    });

    it('answers 409 when the owner already has an ownership of the car', async () => {
      usersService.exists.mockResolvedValue(true);
      carOwnershipsRepository.carExists.mockResolvedValue(true);
      carOwnershipsRepository.create.mockRejectedValue({ code: 11000 });

      await expect(service.create(createDto)).rejects.toThrow(
        new ConflictException(OWNERSHIP_ALREADY_EXISTS),
      );
    });

    it('rethrows other write errors', async () => {
      const error = new Error('boom');
      usersService.exists.mockResolvedValue(true);
      carOwnershipsRepository.carExists.mockResolvedValue(true);
      carOwnershipsRepository.create.mockRejectedValue(error);

      await expect(service.create(createDto)).rejects.toBe(error);
    });
  });

  it('lists a page of ownerships by owner id', async () => {
    const query = { limit: 10 };
    const page = { items: [ownership], nextCursor: null };
    carOwnershipsRepository.findPageByOwnerId.mockResolvedValue(page);

    await expect(service.findPageByOwnerId(ownerId, query)).resolves.toBe(page);
    expect(carOwnershipsRepository.findPageByOwnerId).toHaveBeenCalledWith(
      ownerId,
      query,
    );
  });

  it("removes a deleted car's ownerships, open invitations and pending transfer", async () => {
    const carId = createDto.car;

    await service.removeCarDependents(carId, session as never);

    expect(carOwnershipsRepository.deleteAllByCarId).toHaveBeenCalledWith(
      carId,
      session,
    );
    expect(
      carOwnershipsRepository.deleteOpenInvitationsByCarId,
    ).toHaveBeenCalledWith(carId, session);
    expect(transferRequestsRepository.deletePendingForCar).toHaveBeenCalledWith(
      carId,
      session,
    );
  });

  describe('update', () => {
    const id = 'ownership-id';
    const updateDto: UpdateCarOwnershipDto = {
      category: 'Company fleet',
    };

    it('returns the updated ownership', async () => {
      carOwnershipsRepository.updateOwned.mockResolvedValue(ownership);

      await expect(service.updateOwned(id, ownerId, updateDto)).resolves.toBe(
        ownership,
      );
      expect(carOwnershipsRepository.updateOwned).toHaveBeenCalledWith(
        id,
        ownerId,
        updateDto,
      );
    });

    it('rejects when the user has no such ownership', async () => {
      carOwnershipsRepository.updateOwned.mockResolvedValue(null);

      await expect(service.updateOwned(id, ownerId, updateDto)).rejects.toThrow(
        new NotFoundException(OWNERSHIP_NOT_FOUND),
      );
    });
  });

  describe('remove', () => {
    const id = ownership._id.toString();

    const otherOwnerId = '507f1f77bcf86cd799439099';

    beforeEach(() => {
      carOwnershipsRepository.lockCarAndFindOwnerId.mockResolvedValue(
        otherOwnerId,
      );
    });

    it("keeps the main owner's ownership", async () => {
      carOwnershipsRepository.lockCarAndFindOwnerId.mockResolvedValue(ownerId);
      carOwnershipsRepository.findOwned.mockResolvedValue(ownership);
      carOwnershipsRepository.countByCarId.mockResolvedValue(2);

      await expect(service.removeOwned(id, ownerId)).rejects.toThrow(
        ConflictException,
      );
      expect(carOwnershipsRepository.delete).not.toHaveBeenCalled();
    });

    it("removes a non-main owner's ownership when the car has others", async () => {
      carOwnershipsRepository.findById.mockResolvedValue(ownership);
      carOwnershipsRepository.countByCarId.mockResolvedValue(2);
      carOwnershipsRepository.delete.mockResolvedValue(ownership);

      await expect(service.remove(id)).resolves.toBe(ownership);
      expect(carOwnershipsRepository.delete).toHaveBeenCalledWith(id, session);
    });

    it("keeps the car's only ownership", async () => {
      carOwnershipsRepository.findOwned.mockResolvedValue(ownership);
      carOwnershipsRepository.countByCarId.mockResolvedValue(1);

      await expect(service.removeOwned(id, ownerId)).rejects.toThrow(
        ConflictException,
      );
      expect(carOwnershipsRepository.delete).not.toHaveBeenCalled();
    });

    it('rejects removing an ownership the user does not have', async () => {
      carOwnershipsRepository.findOwned.mockResolvedValue(null);

      await expect(service.removeOwned(id, ownerId)).rejects.toThrow(
        new NotFoundException(OWNERSHIP_NOT_FOUND),
      );
      expect(carOwnershipsRepository.delete).not.toHaveBeenCalled();
    });
  });

  it('removeUserLinks removes every tie to other people’s cars, open offers first', async () => {
    await service.removeUserLinks(ownerId);

    const steps = [
      transferRequestsRepository.cancelPendingOfUser,
      carOwnershipsRepository.deleteOpenInvitationsOfUser,
      transferRequestsRepository.removeDriverEverywhere,
      carOwnershipsRepository.deleteCoOwnerships,
    ];
    for (const step of steps) expect(step).toHaveBeenCalledWith(ownerId);
    const order = steps.map((step) => step.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
