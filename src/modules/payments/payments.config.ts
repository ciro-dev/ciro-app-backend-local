import type { ConfigService } from '@nestjs/config';

export const PAYMENTS_QUEUE = 'payments-maintenance';
export const PAYMENTS_SWEEP_JOB = 'sweep';
export const PAYMENTS_SWEEP_SCHEDULER = 'payments-sweep';

/** Most payments one job run handles in each of its steps. */
export const PAYMENTS_SWEEP_BATCH = 100;
/** Most payments one stuck alert lists by id. */
export const STUCK_ALERT_LISTED = 20;

const FIRST_RECHECK_MS = 5 * 60 * 1000;
const LONGEST_RECHECK_MS = 6 * 60 * 60 * 1000;

export const PAYMENTS_CONFIG = Symbol('PAYMENTS_CONFIG');

export interface PaymentsConfig {
  /** How often the recovery job runs. */
  sweepIntervalMs: number;
  /** A payment with no result is first checked this long after it started. */
  statusCheckAfterMs: number;
  /** A payment still open this long after it started raises one alert. */
  stuckAlertAfterMs: number;
  /** A payment with no word of money this long after it started fails. */
  expireAfterMs: number;
  /** Failed attempts to credit a paid payment before a person reviews it. */
  maxCreditAttempts: number;
}

export const DEFAULT_PAYMENTS_CONFIG: PaymentsConfig = {
  sweepIntervalMs: 5 * 60 * 1000,
  statusCheckAfterMs: 10 * 60 * 1000,
  stuckAlertAfterMs: 60 * 60 * 1000,
  expireAfterMs: 24 * 60 * 60 * 1000,
  maxCreditAttempts: 5,
};

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads the PAYMENTS_* settings once. A missing or bad value uses the default. */
export function readPaymentsConfig(config: ConfigService): PaymentsConfig {
  const read = (name: string, fallback: number) =>
    positiveInt(config.get<unknown>(name), fallback);
  return {
    sweepIntervalMs: read(
      'PAYMENTS_SWEEP_INTERVAL_MS',
      DEFAULT_PAYMENTS_CONFIG.sweepIntervalMs,
    ),
    statusCheckAfterMs: read(
      'PAYMENTS_STATUS_CHECK_AFTER_MS',
      DEFAULT_PAYMENTS_CONFIG.statusCheckAfterMs,
    ),
    stuckAlertAfterMs: read(
      'PAYMENTS_STUCK_ALERT_AFTER_MS',
      DEFAULT_PAYMENTS_CONFIG.stuckAlertAfterMs,
    ),
    expireAfterMs: read(
      'PAYMENTS_EXPIRE_AFTER_MS',
      DEFAULT_PAYMENTS_CONFIG.expireAfterMs,
    ),
    maxCreditAttempts: read(
      'PAYMENTS_MAX_CREDIT_ATTEMPTS',
      DEFAULT_PAYMENTS_CONFIG.maxCreditAttempts,
    ),
  };
}

/**
 * How long to wait after a payment's n-th status check: 5, 10 and 20
 * minutes, and so on, up to 6 hours.
 */
export function recheckDelayMs(checksDone: number): number {
  const doublings = Math.min(Math.max(0, checksDone - 1), 20);
  return Math.min(LONGEST_RECHECK_MS, FIRST_RECHECK_MS * 2 ** doublings);
}
