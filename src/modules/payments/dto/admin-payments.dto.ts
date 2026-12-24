import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaymentStatus } from '../enums/payment-status.enum';

export class ListPaymentsQueryDto {
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/** A refund an admin made in the provider's dashboard. */
export class RecordRefundDto {
  @IsInt()
  @Min(1)
  amountHalalas: number;

  /** The refund's reference in the provider's dashboard. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  providerReference: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}

export class CompletePaymentDto {
  /** What the admin checked in the provider's dashboard. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  note: string;
}
