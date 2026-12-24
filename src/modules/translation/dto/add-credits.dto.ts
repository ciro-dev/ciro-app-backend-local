import { IsInt, IsMongoId, Max, Min } from 'class-validator';

/** A year of speech. Catches a slip, such as a phone number in `seconds`. */
const MAX_SECONDS = 365 * 24 * 60 * 60;

export class AddCreditsDto {
  @IsMongoId()
  userId: string;

  @IsInt()
  @Min(1)
  @Max(MAX_SECONDS)
  seconds: number;
}
