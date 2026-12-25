import type { ConfigService } from '@nestjs/config';
import { readReviewLogin } from '../../../config/review-login';

export const APPLE_CONFIG = Symbol('APPLE_CONFIG');

/**
 * The Apple in-app purchase settings, read once. They are checked at
 * startup only when a purpose sells through Apple.
 */
export interface AppleConfig {
  /** The app's bundle ID. Apple signs it into every transaction. */
  bundleId?: string;
  /** The app's numeric Apple ID. Needed to verify Production transactions. */
  appAppleId?: number;
  /**
   * Users who may buy with sandbox money on a production server, such as
   * the demo account given to App Review.
   */
  sandboxUserIds: ReadonlySet<string>;
  /**
   * The number App Review logs in with. It may buy with sandbox money too: a
   * reviewer who deletes the account gets another user ID at the next login.
   */
  reviewPhoneNumber?: string;
  /** True on a production server. */
  production: boolean;
  /** Settings that could not be read, for the startup error. */
  problems: string[];
}

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const APPLE_ID = /^[1-9][0-9]*$/;

export function readAppleConfig(config: ConfigService): AppleConfig {
  const problems: string[] = [];
  const text = (name: string) => {
    const value = config.get<unknown>(name);
    if (typeof value === 'string') return value.trim();
    // Joi may give a number, such as the app's Apple ID.
    return typeof value === 'number' ? String(value) : '';
  };

  const rawAppId = text('APPLE_APP_APPLE_ID');
  let appAppleId: number | undefined;
  if (rawAppId) {
    const parsed = Number(rawAppId);
    if (APPLE_ID.test(rawAppId) && Number.isSafeInteger(parsed)) {
      appAppleId = parsed;
    } else {
      problems.push("APPLE_APP_APPLE_ID must be the app's numeric Apple ID");
    }
  }

  const sandboxUserIds = new Set<string>();
  text('APPLE_SANDBOX_USER_IDS')
    .split(',')
    .map((id) => id.trim())
    .forEach((id, index) => {
      if (!id) return;
      if (OBJECT_ID.test(id)) sandboxUserIds.add(id.toLowerCase());
      else {
        problems.push(
          `entry ${index + 1} of APPLE_SANDBOX_USER_IDS is not a user ID`,
        );
      }
    });

  return {
    bundleId: text('APPLE_BUNDLE_ID') || undefined,
    appAppleId,
    sandboxUserIds,
    reviewPhoneNumber: readReviewLogin(config)?.phoneNumber,
    production: config.get<string>('NODE_ENV') === 'production',
    problems,
  };
}

/** Throws when a purpose sells through Apple but a setting is missing or wrong. */
export function assertAppleConfig(config: AppleConfig): void {
  const problems = [...config.problems];
  if (!config.bundleId) problems.push('APPLE_BUNDLE_ID is required');
  if (config.production && config.appAppleId === undefined) {
    problems.push('APPLE_APP_APPLE_ID is required in production');
  }
  if (problems.length > 0) {
    throw new Error(
      `Apple in-app purchase is selected, but ${problems.join('; ')}`,
    );
  }
}
