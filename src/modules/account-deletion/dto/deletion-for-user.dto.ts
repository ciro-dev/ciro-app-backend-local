import { IsInternationalPhoneNumber } from '../../../common/decorators/is-phone-number.decorator';
import { ConfirmAccountDeletionDto } from './confirm-account-deletion.dto';

/** Body of `POST /admin/account-deletions/send-otp`. */
export class DeletionForUserDto {
  /** The number of the account, for example `+966501234567`. */
  @IsInternationalPhoneNumber()
  phoneNumber: string;
}

/** Body of `POST /admin/account-deletions/confirm`. */
export class ConfirmDeletionForUserDto extends ConfirmAccountDeletionDto {
  @IsInternationalPhoneNumber()
  phoneNumber: string;
}
