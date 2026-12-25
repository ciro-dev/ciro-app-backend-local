import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClientSession } from 'mongoose';
import { toIdString } from '../mapper.utils';
import { CreateCarOwnershipDto } from './dto/create-car-ownership.dto';
import { UpdateCarOwnershipDto } from './dto/update-car-ownership.dto';
import { CarOwnershipsRepository } from './car-ownerships.repository';
import { UsersService } from '../../users/users.service';
import {
  CarOwnership,
  CarOwnershipLean,
  DEFAULT_OWNERSHIP_CATEGORY,
} from './schema/car-ownership.schema';
import { CursorQuery, Page } from '../common/pagination';
import { rethrowDuplicateKey } from '../common/errors';
import { CAR_NOT_FOUND } from '../cars/consts/car.constants';
import {
  LAST_OWNERSHIP_PROTECTED,
  MAIN_OWNERSHIP_PROTECTED,
  OWNER_NOT_FOUND,
  OWNERSHIP_ALREADY_EXISTS,
  OWNERSHIP_NOT_FOUND,
} from './consts/car-ownership.constants';
import { CarTransferRequestsRepository } from './transfer-requests/car-transfer-requests.repository';

@Injectable()
export class CarOwnershipsService {
  constructor(
    private readonly carOwnershipsRepository: CarOwnershipsRepository,
    private readonly transferRequestsRepository: CarTransferRequestsRepository,
    private readonly usersService: UsersService,
  ) {}

  async create(
    createCarOwnershipDto: CreateCarOwnershipDto,
  ): Promise<CarOwnership> {
    const existingUser = await this.usersService.exists(
      createCarOwnershipDto.owner,
    );

    if (!existingUser) {
      throw new NotFoundException(OWNER_NOT_FOUND);
    }

    const existingCar = await this.carOwnershipsRepository.carExists(
      createCarOwnershipDto.car,
    );

    if (!existingCar) {
      throw new NotFoundException(CAR_NOT_FOUND);
    }

    try {
      return await this.carOwnershipsRepository.create(createCarOwnershipDto);
    } catch (error) {
      rethrowDuplicateKey(error, OWNERSHIP_ALREADY_EXISTS);
    }
  }

  runInTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.carOwnershipsRepository.runInTransaction(fn);
  }

  /** For a car that was just created, so owner and car are known to exist. */
  async createForNewCar(
    ownerId: string,
    carId: string,
    session: ClientSession,
  ): Promise<void> {
    await this.carOwnershipsRepository.create(
      { owner: ownerId, car: carId, category: DEFAULT_OWNERSHIP_CATEGORY },
      session,
    );
  }

  findPageByOwnerId(
    ownerId: string,
    query: CursorQuery,
  ): Promise<Page<CarOwnershipLean>> {
    return this.carOwnershipsRepository.findPageByOwnerId(ownerId, query);
  }

  hasOwnership(ownerId: string, carId: string): Promise<boolean> {
    return this.carOwnershipsRepository.existsForOwnerAndCar(ownerId, carId);
  }

  async findById(id: string): Promise<CarOwnershipLean> {
    const ownership = await this.carOwnershipsRepository.findById(id);

    if (!ownership) {
      throw new NotFoundException(OWNERSHIP_NOT_FOUND);
    }

    return ownership;
  }

  /** Changes only `category`, so the unique `{ owner, car }` index holds. */
  async updateOwned(
    id: string,
    ownerId: string,
    updateCarOwnershipDto: UpdateCarOwnershipDto,
  ): Promise<CarOwnershipLean> {
    const updatedOwnership = await this.carOwnershipsRepository.updateOwned(
      id,
      ownerId,
      updateCarOwnershipDto,
    );

    // Same answer for "missing" and "someone else's", so ids are not probeable.
    if (updatedOwnership === null) {
      throw new NotFoundException(OWNERSHIP_NOT_FOUND);
    }

    return updatedOwnership;
  }

  async removeOwned(id: string, ownerId: string): Promise<CarOwnershipLean> {
    return this.runInTransaction(async (session) => {
      const ownership = await this.carOwnershipsRepository.findOwned(
        id,
        ownerId,
        session,
      );
      return this.deleteUnlessProtected(ownership, session);
    });
  }

  async remove(id: string): Promise<CarOwnershipLean> {
    return this.runInTransaction(async (session) => {
      const ownership = await this.carOwnershipsRepository.findById(
        id,
        session,
      );
      return this.deleteUnlessProtected(ownership, session);
    });
  }

  /**
   * Deletes what hangs off a car that is being deleted: all its ownerships,
   * its unanswered driver invitations and its pending transfer request.
   * Runs in the caller's transaction.
   */
  async removeCarDependents(
    carId: string,
    session: ClientSession,
  ): Promise<void> {
    await this.carOwnershipsRepository.deleteAllByCarId(carId, session);
    await this.carOwnershipsRepository.deleteOpenInvitationsByCarId(
      carId,
      session,
    );
    await this.transferRequestsRepository.deletePendingForCar(carId, session);
  }

  /**
   * For a deleted account: removes what ties the user to other people's
   * cars. They stop driving and co-owning them, their open invitations are
   * deleted and their open transfers are cancelled. Their own cars are
   * removed by `CarsService.removeAllOwned`. Safe to repeat.
   */
  async removeUserLinks(userId: string): Promise<void> {
    // Open offers first, so none can be accepted after the rest is removed.
    await this.transferRequestsRepository.cancelPendingOfUser(userId);
    await this.carOwnershipsRepository.deleteOpenInvitationsOfUser(userId);
    await this.transferRequestsRepository.removeDriverEverywhere(userId);
    await this.carOwnershipsRepository.deleteCoOwnerships(userId);
  }

  /**
   * The main owner's record only moves by transfer, and a car keeps at least
   * one ownership. Deleting the car removes them all.
   */
  private async deleteUnlessProtected(
    ownership: CarOwnershipLean | null,
    session: ClientSession,
  ): Promise<CarOwnershipLean> {
    if (!ownership) {
      throw new NotFoundException(OWNERSHIP_NOT_FOUND);
    }

    const carId = toIdString(ownership.car);
    const mainOwnerId =
      await this.carOwnershipsRepository.lockCarAndFindOwnerId(carId, session);

    if (toIdString(ownership.owner) === mainOwnerId) {
      throw new ConflictException(MAIN_OWNERSHIP_PROTECTED);
    }

    const count = await this.carOwnershipsRepository.countByCarId(
      carId,
      session,
    );

    if (count <= 1) {
      throw new ConflictException(LAST_OWNERSHIP_PROTECTED);
    }

    const deleted = await this.carOwnershipsRepository.delete(
      toIdString(ownership._id),
      session,
    );

    if (!deleted) {
      throw new NotFoundException(OWNERSHIP_NOT_FOUND);
    }

    return deleted;
  }
}
