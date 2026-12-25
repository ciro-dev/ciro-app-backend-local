import { IsNotEmpty, IsString, Length } from 'class-validator';
import { IsInternationalPhoneNumber } from '../../../common/decorators/is-phone-number.decorator';

export class VerifyOtpDto {
  @IsInternationalPhoneNumber()
  phoneNumber: string;

  @IsNotEmpty()
  @IsString()
  @Length(6, 6)
  code: string;
}
