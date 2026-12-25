import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class LogoutDto {
  /** The phone's current refresh token: it names the session to end. */
  @IsNotEmpty()
  @IsString()
  refreshToken: string;

  /** This phone's push token, so the logged-out phone gets no more pushes. */
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  deviceToken?: string;

  /** This iPhone's call token (`apns-voip`), so that it stops ringing too. */
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  voipToken?: string;
}
