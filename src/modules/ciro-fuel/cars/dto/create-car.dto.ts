import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsMongoId,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { VehicleCategory } from '../enum/vehicle-category.enum';
import { FuelTypes } from '../../fuel-prices/enum/fuel-types-enum';
import { OwnershipCategory } from '../enum/ownership-category.enum';
import {
  CAR_TEXT_MAX_LENGTH,
  DEVICE_ID_MAX_LENGTH,
  DEVICE_ID_PATTERN,
  MAX_LIFETIME_KILOMETERS,
  MAX_TANK_CAPACITY_LITERS,
} from '../consts/car.constants';

// Three of the 17 Latin KSA plate letters + 1-4 digits ("ABJ1234"; C, F, I, M,
// O, P, Q, W, Y are not used), or Arabic letters + Western or Arabic-Indic
// digits ("أبح1234"). Spaces are stripped before matching.
const KSA_PLATE =
  /^(?:[ABJDRSXTEGKLZNHUV]{3}\d{1,4}|[أابحدرسصطعقكلمنهوىي]{3}[0-9٠-٩]{1,4})$/;

export class CreateCarDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(CAR_TEXT_MAX_LENGTH)
  model: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(CAR_TEXT_MAX_LENGTH)
  brand: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty()
  @Matches(KSA_PLATE, {
    message: 'licensePlate must be a valid KSA plate (3 letters + 1-4 digits)',
  })
  licensePlate: string;

  @IsEnum(VehicleCategory)
  vehicleCategory: VehicleCategory;

  @IsEnum(FuelTypes)
  fuelType: FuelTypes;

  @IsNumber()
  @Min(0)
  @Max(MAX_LIFETIME_KILOMETERS)
  lifeTimeKilometers: number;

  // No `image`: the car gets its model's shared image (CarModelImagesService).

  @IsBoolean()
  @IsOptional()
  isActive: boolean;

  @IsMongoId()
  @IsNotEmpty()
  owner: string;

  @IsNumber()
  @Min(1)
  @Max(MAX_TANK_CAPACITY_LITERS)
  tankCapacity: number;

  @IsEnum(OwnershipCategory)
  @IsOptional()
  ownershipCategory?: OwnershipCategory;

  /**
   * B-26: the UID of the car's NFC tag, scanned by the owner in the app.
   * Optional; unique across live cars (409 FUEL_DEVICE_TAKEN). Stored trimmed
   * and upper-cased, as lookups compare it (B-10). Inherited by the owner's
   * create and update and by the admin routes.
   */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(DEVICE_ID_MAX_LENGTH)
  @Matches(DEVICE_ID_PATTERN)
  @IsOptional()
  nfcId?: string;
}
