export const ACCOUNT_DELETION_QUEUE = 'account-deletion';

/** Cleans up after one deleted account. */
export const ACCOUNT_CLEANUP_JOB = 'cleanup';

/** Queues every unfinished cleanup again. */
export const ACCOUNT_CLEANUP_SWEEP_JOB = 'cleanup-sweep';
export const ACCOUNT_CLEANUP_SWEEP_SCHEDULER = 'account-cleanup-sweep';
export const ACCOUNT_CLEANUP_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Most unfinished cleanups one sweep queues. */
export const ACCOUNT_CLEANUP_SWEEP_LIMIT = 200;

/** Staff are told when a cleanup is not finished after this long. */
export const ACCOUNT_CLEANUP_OVERDUE_MS = 60 * 60 * 1000;
/** And again after this long, while it is still not finished. */
export const ACCOUNT_CLEANUP_ALERT_REPEAT_MS = 24 * 60 * 60 * 1000;

/** Why an account cannot be deleted yet. The app shows a text for each. */
export enum DeletionBlocker {
  /** Request a refund first. */
  WALLET_NOT_EMPTY = 'WALLET_NOT_EMPTY',
  /** Staff have not paid all of the refund yet. */
  REFUND_IN_PROGRESS = 'REFUND_IN_PROGRESS',
  /** Unlink the children first. */
  ACCOUNT_IS_PARENT = 'ACCOUNT_IS_PARENT',
  /** A payment is paid but not credited yet, or staff are checking it. */
  PAYMENT_OPEN = 'PAYMENT_OPEN',
  /** A fuel session is open, as the owner or the driver of the car. */
  FUEL_SESSION_ACTIVE = 'FUEL_SESSION_ACTIVE',
  /** A fuel payment is not settled yet, as the owner or the driver. */
  FUEL_PAYMENT_OPEN = 'FUEL_PAYMENT_OPEN',
}
