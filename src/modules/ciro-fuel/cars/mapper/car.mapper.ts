import { Types } from 'mongoose';
import { User } from 'src/modules/users/schemas/user.schema';
import {
  CarSummaryResponseDto,
  CarResponseDto,
  PopulatedCarResponseDto,
  PopulatedUserResponseDto,
  RestrictedCarResponseDto,
} from '../interface/car-response.dto';
import { Car } from '../schemas/car.schema';
import { toIdString } from '../../mapper.utils';
import { OwnershipCategory } from '../enum/ownership-category.enum';

export class CarMapper {
  static toResponseDto(entity: Car): CarResponseDto {
    return {
      id: toIdString(entity._id),
      model: entity.model,
      brand: entity.brand,
      licensePlate: entity.licensePlate,
      vehicleCategory: entity.vehicleCategory,
      fuelType: entity.fuelType,
      lifeTimeKilometers: entity.lifeTimeKilometers,
      tankCapacity: entity.tankCapacity,
      ownershipCategory: entity.ownershipCategory ?? OwnershipCategory.PRIVATE,
      image: entity.image,
      isActive: entity.isActive,
      driverIds: entity.drivers?.map(toIdString) ?? [],
      ownerId: toIdString(entity.owner),
      isGpsEnabled: entity.isGpsEnabled,
      gpsId: entity.gpsId,
      nfcId: entity.nfcId,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  /**
   * User-facing: the full DTO for the main owner, the restricted one for
   * anyone else who may view the car. Admin routes use `toResponseDto`.
   */
  static toViewerResponseDto(
    entity: Car,
    viewerId: string,
  ): CarResponseDto | RestrictedCarResponseDto {
    const full = CarMapper.toResponseDto(entity);
    if (full.ownerId === viewerId) return full;

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { driverIds, gpsId, nfcId, ...restricted } = full;
    return restricted;
  }

  /**
   * B-05 `GET /cars/driving`: the caller drives these cars, so the device
   * ids are left out. `nfcId` starts fueling and is never sent to a driver
   * (G-38); the main owner reads it from `/cars/me` and `/cars/:id`.
   */
  static toPopulatedResponseDto(entity: Car): PopulatedCarResponseDto {
    const drivers = entity.drivers ?? [];
    return {
      id: toIdString(entity._id),
      model: entity.model,
      brand: entity.brand,
      licensePlate: entity.licensePlate,
      vehicleCategory: entity.vehicleCategory,
      fuelType: entity.fuelType,
      lifeTimeKilometers: entity.lifeTimeKilometers,
      tankCapacity: entity.tankCapacity,
      ownershipCategory: entity.ownershipCategory ?? OwnershipCategory.PRIVATE,
      image: entity.image,
      isActive: entity.isActive,
      isGpsEnabled: entity.isGpsEnabled,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      owner: this.toPopulatedUserResponseDto(entity.owner),
      drivers: drivers.map((driver) => this.toPopulatedUserResponseDto(driver)),
    };
  }

  static toPopulatedUserResponseDto(
    user: User | Types.ObjectId,
  ): PopulatedUserResponseDto {
    if (user instanceof Types.ObjectId) {
      return { id: user.toHexString() };
    }

    return {
      id: toIdString(user._id),
      name: user.name,
      avatarUrl: user.avatarUrl,
      ciroId: user.ciroId,
    };
  }

  static toCarSummaryResponseDto(
    entity: Car | Types.ObjectId | Partial<Car>,
  ): CarSummaryResponseDto {
    if (entity instanceof Types.ObjectId) {
      return { id: entity.toHexString() };
    }
    if (!entity._id) {
      throw new TypeError('Expected a populated car with an _id');
    }

    return {
      id: toIdString(entity._id),
      model: entity.model,
      brand: entity.brand,
      licensePlate: entity.licensePlate,
      vehicleCategory: entity.vehicleCategory,
      fuelType: entity.fuelType,
      lifeTimeKilometers: entity.lifeTimeKilometers,
      tankCapacity: entity.tankCapacity,
      ownershipCategory: entity.ownershipCategory,
      image: entity.image,
      isActive: entity.isActive,
    };
  }
}
