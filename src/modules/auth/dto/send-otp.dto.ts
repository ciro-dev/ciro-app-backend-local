import { IsInternationalPhoneNumber } from '../../../common/decorators/is-phone-number.decorator';

export class SendOtpDto {
  @IsInternationalPhoneNumber()
  phoneNumber: string;
}
