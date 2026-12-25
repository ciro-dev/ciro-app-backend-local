import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { ReportReason } from '../report-reason';
import { ReportTarget } from '../schemas/report.schema';

/** `customReason` is required with the reason `other`, and ignored without. */
export class ReportDto {
  @IsEnum(ReportReason)
  reason: ReportReason;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @ValidateIf((o: ReportDto) => o.reason === ReportReason.OTHER)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  customReason?: string;
}

/** Reels have a route of their own: `POST /api/reels/:id/report`. */
const REPORTED_HERE = Object.values(ReportTarget).filter(
  (target) => target !== ReportTarget.REEL,
);

/** Body of `POST /reports`. */
export class CreateReportDto extends ReportDto {
  @IsIn(REPORTED_HERE)
  targetType: ReportTarget;

  /** The id the app knows: for a message its `clientMessageId`. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  targetId: string;
}
