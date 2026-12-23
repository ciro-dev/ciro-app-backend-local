import {
  NotificationSettings,
  PrivacyAudience,
  PrivacySettings,
} from '../schemas/user.schema';

/**
 * Same values as the schema defaults. Lean reads skip schema defaults, so
 * every reader of `privacy` / `notificationSettings` fills gaps from here.
 */
export const DEFAULT_PRIVACY: PrivacySettings = {
  lastSeen: PrivacyAudience.CONTACTS,
  profilePhoto: PrivacyAudience.EVERYONE,
  about: PrivacyAudience.CONTACTS,
  status: PrivacyAudience.CONTACTS,
};

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  messages: true,
  calls: true,
  status: true,
  app: true,
};
