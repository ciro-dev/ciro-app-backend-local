import { applyDecorators } from '@nestjs/common';
import { Transform, Type, type TransformFnParams } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import { PRODUCT_TYPES, type ProductType } from '../subscription.types';

export const UNITS_NEVER_CHANGE =
  'units never change: add a new package and turn this one off';

/**
 * Keeps the value as it was sent. The global pipe converts a value to the
 * declared type, so `"false"` would become `true` and `"100"` would become
 * 100. Prices, units and switches must arrive as JSON numbers and booleans.
 */
function AsSent(): PropertyDecorator {
  return Transform(
    ({ obj, key }: TransformFnParams) => (obj as Record<string, unknown>)[key],
  );
}

/** Like `AsSent`, with text trimmed. */
function AsSentTrimmed(): PropertyDecorator {
  return Transform(({ obj, key }: TransformFnParams) => {
    const value = (obj as Record<string, unknown>)[key];
    return typeof value === 'string' ? value.trim() : value;
  });
}

/** Checks the field only when it is sent. `null` is checked, and fails. */
function IfSent(): PropertyDecorator {
  return ValidateIf((_: object, value: unknown) => value !== undefined);
}

/** Refuses the field whenever it is sent, with `message`. */
function Refused(message: string): PropertyDecorator {
  return applyDecorators(
    IfSent(),
    ValidateBy(
      { name: 'refused', validator: { validate: () => false } },
      { message },
    ),
  );
}

export class ListProductsQueryDto {
  @IsString()
  @IsNotEmpty()
  service: string;
}

export class CreateProductDto {
  @AsSent()
  @IsString()
  @IsNotEmpty()
  service: string;

  @AsSentTrimmed()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @AsSent()
  @IsIn(PRODUCT_TYPES)
  type: ProductType;

  /** In the service's unit, such as seconds. Never changes. */
  @AsSent()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  units: number;

  @AsSent()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  priceHalalas: number;

  /** The App Store product that sells this package. Never changes. */
  @IfSent()
  @AsSent()
  @IsString()
  @IsNotEmpty()
  appleProductId?: string;

  @IfSent()
  @AsSent()
  @IsInt()
  sortOrder?: number;

  @IfSent()
  @AsSent()
  @IsBoolean()
  active?: boolean;
}

/** Leave a field out to keep it. */
export class UpdateProductDto {
  @IfSent()
  @AsSentTrimmed()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @IfSent()
  @AsSent()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  priceHalalas?: number;

  /** `false` stops selling the product. Products are never deleted. */
  @IfSent()
  @AsSent()
  @IsBoolean()
  active?: boolean;

  @IfSent()
  @AsSent()
  @IsInt()
  sortOrder?: number;

  /**
   * The App Store product that sells this package. Set once: a package
   * that has one keeps it.
   */
  @IfSent()
  @AsSent()
  @IsString()
  @IsNotEmpty()
  appleProductId?: string;

  /** Refused, so old payments always match what was sold. */
  @Refused(UNITS_NEVER_CHANGE)
  units?: unknown;

  /** The version that was read before this change. */
  @AsSent()
  @IsInt()
  @Min(1)
  version: number;
}

export class ProductHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
