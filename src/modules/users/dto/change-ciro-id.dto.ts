import { Transform } from 'class-transformer';
import { IsString, Matches } from 'class-validator';
import { CIRO_ID_PATTERN } from '../ciro-id.util';

/** Body of `PUT /users/me/ciro-id`. Uppercase letters become lowercase. */
export class ChangeCiroIdDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsString()
  @Matches(CIRO_ID_PATTERN, {
    message: 'ciroId must be 3-30 characters: letters, digits or "_" only.',
  })
  ciroId: string;
}
