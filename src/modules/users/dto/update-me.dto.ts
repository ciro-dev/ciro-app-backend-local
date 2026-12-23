import {
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { UserLanguage } from '../schemas/user.schema';

/** A file under the static `/uploads` folder; no `..`, one extension. */
const UPLOAD_PATH_RE = /^\/uploads\/[A-Za-z0-9_\-/]+\.[A-Za-z0-9]+$/;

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
   * Send "" to remove the avatar. Accepts an absolute URL (`require_tld:
   * false` allows local dev hosts) or a server upload path such as the
   * `/uploads/avatars/<file>` that `POST /users/me/avatar` stores, so a
   * profile read from `GET /users/me` can be sent back unchanged. The service
   * rejects an uploaded avatar that is not the user's current one.
   */
  @IsOptional()
  @IsString()
  @ValidateIf(
    (_: unknown, value: unknown) =>
      value !== '' && !UPLOAD_PATH_RE.test(String(value)),
  )
  @IsUrl({ require_tld: false })
  avatarUrl?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsEnum(UserLanguage)
  language?: UserLanguage;
}
