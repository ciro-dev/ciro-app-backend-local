import { FuelTypes } from '../../fuel-prices/enum/fuel-types-enum';
import { VehicleCategory } from '../enum/vehicle-category.enum';
import { OwnershipCategory } from '../enum/ownership-category.enum';

export interface PopulatedUserResponseDto {
  id: string;
  name?: string;
  avatarUrl?: string;
  ciroId?: string;
}

export interface CarSummaryResponseDto {
  id: string;
  model?: string;
  brand?: string;
  licensePlate?: string;
  vehicleCategory?: VehicleCategory;
  fuelType?: FuelTypes;
  lifeTimeKilometers?: number;
  tankCapacity?: number;
  ownershipCategory?: OwnershipCategory;
  image?: string;
  isActive?: boolean;
}

export interface CarResponseDto {
  id: string;
  model: string;
  brand: string;
  licensePlate: string;
  vehicleCategory: VehicleCategory;
  fuelType: FuelTypes;
  lifeTimeKilometers: number;
  tankCapacity: number;
  ownershipCategory: OwnershipCategory;
  image: string;
  isActive: boolean;
  driverIds: string[];
  ownerId: string;
  isGpsEnabled?: boolean;
  gpsId?: string;
  nfcId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * What a co-owner or driver sees: no device ids (`nfcId` pays for fuel) and
 * no list of the other drivers. Only the main owner gets `CarResponseDto`.
 */
export type RestrictedCarResponseDto = Omit<
  CarResponseDto,
  'driverIds' | 'gpsId' | 'nfcId'
>;

export interface PopulatedCarResponseDto {
  id: string;
  model: string;
  brand: string;
  licensePlate: string;
  vehicleCategory: VehicleCategory;
  fuelType: FuelTypes;
  lifeTimeKilometers: number;
  tankCapacity: number;
  ownershipCategory: OwnershipCategory;
  image: string;
  isActive: boolean;
  drivers: PopulatedUserResponseDto[];
  owner: PopulatedUserResponseDto;
  isGpsEnabled?: boolean;
  // No `gpsId` / `nfcId`: drivers never get device ids (G-38).
  createdAt: Date;
  updatedAt: Date;
}
