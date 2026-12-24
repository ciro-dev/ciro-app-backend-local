import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

/** Leave a field out to keep it. `null` clears `fallback` or `testOption`. */
export class UpdateAiServiceDto {
  @ValidateIf((dto: UpdateAiServiceDto) => dto.option !== undefined)
  @IsString()
  @IsNotEmpty()
  option?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  fallback?: string | null;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  testOption?: string | null;

  /** Replaces the whole list. */
  @ValidateIf((dto: UpdateAiServiceDto) => dto.testUsers !== undefined)
  @IsArray()
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  testUsers?: string[];

  /** The version that was read before this change. */
  @IsInt()
  @Min(1)
  version: number;
}

export class CheckAiServiceDto {
  @IsString()
  @IsNotEmpty()
  option: string;
}

export class AiServiceHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
