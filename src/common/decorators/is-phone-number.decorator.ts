import { Matches } from 'class-validator';

/** International format: a plus, the country code and the number (E.164). */
export const PHONE_NUMBER = /^\+[1-9]\d{7,14}$/;

/**
 * For every phone number that a request may send. The value becomes part of
 * Redis keys and goes to the SMS provider, so nothing else may pass.
 */
export const IsInternationalPhoneNumber = () =>
  Matches(PHONE_NUMBER, {
    message: '$property must be a phone number such as +966500000000',
  });
