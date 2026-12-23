import { Transform } from 'class-transformer';
import { IsString, Matches } from 'class-validator';

/** Body of `PUT /users/me/ciro-id`. Uppercase letters become lowercase. */
export class ChangeCiroIdDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsString()
  @Matches(/^[a-z0-9_]{3,30}$/, {
    message: 'ciroId must be 3-30 characters: letters, digits or "_" only.',
  })
  ciroId: string;
}
