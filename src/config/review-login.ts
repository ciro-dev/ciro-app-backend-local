import type { ConfigService } from '@nestjs/config';

/** The phone number and the login code of the store reviewers. */
export interface ReviewLogin {
  phoneNumber: string;
  code: string;
}

/**
 * The people who review the app for Apple and Google cannot receive our SMS.
 * While both settings are filled in, this one number logs in with a fixed
 * code. Null when they are empty.
 */
export function readReviewLogin(config: ConfigService): ReviewLogin | null {
  const phoneNumber = config.get<string>('REVIEW_PHONE_NUMBER');
  const code = config.get<string>('REVIEW_LOGIN_CODE');
  return phoneNumber && code ? { phoneNumber, code } : null;
}

/** Whether people outside the company know the login code of this number. */
export function isReviewNumber(
  config: ConfigService,
  phoneNumber: string,
): boolean {
  const review = readReviewLogin(config);
  return review !== null && review.phoneNumber === phoneNumber;
}
