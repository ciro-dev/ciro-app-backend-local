import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { WalletRefundStatus } from '../schemas/wallet-refund-request.schema';

export class ListWalletRefundsQueryDto {
  @IsOptional()
  @IsEnum(WalletRefundStatus)
  status?: WalletRefundStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/** A bank transfer an admin already made to the user. */
export class RecordBankTransferDto {
  /** The line of the refund request the transfer pays back. */
  @IsMongoId()
  lineId: string;

  @IsInt()
  @Min(1)
  amountHalalas: number;

  /** The bank's reference. The same one on the same line is recorded once. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  reference: string;

  /** For staff only. Do not write bank account numbers here. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
