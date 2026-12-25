import { IsNotEmpty, IsString, Length } from 'class-validator';

/** Body of `POST /users/me/deletion/confirm`. */
export class ConfirmAccountDeletionDto {
  @IsNotEmpty()
  @IsString()
  @Length(6, 6)
  code: string;
}
