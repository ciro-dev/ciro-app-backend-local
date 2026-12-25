import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ReportDecision } from '../schemas/report.schema';

/** Query of `GET /admin/reports`. */
export class ReportsQueryDto {
  @IsOptional()
  @IsIn(['open', 'closed'])
  status: 'open' | 'closed' = 'open';

  @IsOptional()
  @IsMongoId()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit: number = 20;
}

/** Body of `POST /admin/reports/:id/decision`. */
export class ReportDecisionDto {
  @IsEnum(ReportDecision)
  decision: ReportDecision;

  /** For staff only. With `ban` it is also the reason of the ban. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/** Body of `PUT /admin/users/:id/ban`. */
export class BanDto {
  /** For staff only. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}
