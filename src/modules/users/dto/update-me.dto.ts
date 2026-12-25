import {
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { UserLanguage } from '../schemas/user.schema';

/**
 * Body of `PUT /users/me`. Every field is optional; only the fields sent
 * are changed. Phone number, subscription, counters and map flags are not
 * editable here (the global ValidationPipe rejects unknown fields with 400).
 * `ciroId` has its own route, `PUT /users/me/ciro-id`, which limits changes.
 */
export class UpdateMeDto {
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'name must not be empty.' })
  @MaxLength(50)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  bio?: string;

  /**
   * Send "" to remove the avatar. The only other value the service accepts is
   * the current one, so that a profile read from `GET /users/me` can be sent
   * back unchanged. A new picture goes through `POST /users/me/avatar`.
   */
  @IsOptional()
  @IsString()
  avatarUrl?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsEnum(UserLanguage)
  language?: UserLanguage;
}
