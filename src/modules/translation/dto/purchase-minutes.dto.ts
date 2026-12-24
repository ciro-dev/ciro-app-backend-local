import { IsIn, IsInt, IsMongoId, IsOptional, Max, Min } from 'class-validator';
import {
  PAYMENT_PLATFORMS,
  type PaymentPlatform,
} from '../../payments/schemas/payment.schema';

export class ListPackagesQueryDto {
  /** `ios` on iPhone. Left out on Android. */
  @IsOptional()
  @IsIn(PAYMENT_PLATFORMS)
  platform?: PaymentPlatform;
}

export class PurchaseMinutesDto extends ListPackagesQueryDto {
  @IsMongoId()
  packageId: string;

  /** Only compared with the package's price. Never charged. */
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  shownPriceHalalas: number;
}
