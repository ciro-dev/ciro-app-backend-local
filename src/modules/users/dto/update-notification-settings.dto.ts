import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Body of `PUT /users/me/notification-settings`. Every field is optional;
 * only the fields sent are changed. "Vibrate" stays on the device.
 */
export class UpdateNotificationSettingsDto {
  @IsOptional()
  @IsBoolean()
  messages?: boolean;

  @IsOptional()
  @IsBoolean()
  calls?: boolean;

  @IsOptional()
  @IsBoolean()
  status?: boolean;

  @IsOptional()
  @IsBoolean()
  app?: boolean;
}
