import { IsEnum, IsOptional } from 'class-validator';
import { PrivacyAudience } from '../schemas/user.schema';

/**
 * Body of `PUT /users/me/privacy`. Every field is optional; only the fields
 * sent are changed. Each value is `everyone`, `contacts` or `nobody`.
 */
export class UpdatePrivacyDto {
  @IsOptional()
  @IsEnum(PrivacyAudience)
  lastSeen?: PrivacyAudience;

  @IsOptional()
  @IsEnum(PrivacyAudience)
  profilePhoto?: PrivacyAudience;

  @IsOptional()
  @IsEnum(PrivacyAudience)
  about?: PrivacyAudience;

  @IsOptional()
  @IsEnum(PrivacyAudience)
  status?: PrivacyAudience;
}
