import { IsNotEmpty, IsOptional, IsString, Length } from 'class-validator';

/** Body of `POST /auth/change-phone/send-otp`. Same format as login's `phoneNumber`. */
export class SendPhoneChangeOtpDto {
  @IsNotEmpty()
  @IsString()
  newPhoneNumber: string;
}

/** Body of `POST /auth/change-phone/verify`. */
export class VerifyPhoneChangeDto {
  @IsNotEmpty()
  @IsString()
  newPhoneNumber: string;

  @IsNotEmpty()
  @IsString()
  @Length(6, 6)
  code: string;

  /**
   * This phone's push token. The user's other phones are logged out and
   * their push tokens deleted; this one is kept. Without it, this phone's
   * push token is deleted too and the app must register it again
   * (`POST /auth/device-token`).
   */
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  deviceToken?: string;
}
