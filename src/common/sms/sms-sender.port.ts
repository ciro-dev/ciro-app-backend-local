export const SMS_SENDER = 'SMS_SENDER';

/**
 * The one seam between the platform and the SMS provider (Taqnyat), copied
 * from ciro_fuel's `src/common/sms`. `AuthService.sendOtp` is the only
 * consumer.
 *
 * Implementations MUST throw (not swallow) when the provider rejects or
 * cannot confirm the send, so the caller never reports a code as sent when
 * it was not.
 */
export interface SmsSender {
  send(phone: string, message: string): Promise<void>;
}
