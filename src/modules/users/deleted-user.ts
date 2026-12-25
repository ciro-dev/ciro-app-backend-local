/**
 * What a deleted account looks like. The user document stays, because
 * messages, fuel payments and the ledger point at it, but nothing in it
 * tells whose account it was. `User.deletedAt` marks it.
 */

/** Shown as the sender of their messages, and wherever a name is shown. */
export const DELETED_USER_NAME = 'Deleted account';

/**
 * Takes the place of the phone number, which must be set and unique. The
 * real number is free for a new account at once.
 */
export function deletedPhoneNumber(userId: string): string {
  return `deleted:${userId}`;
}
