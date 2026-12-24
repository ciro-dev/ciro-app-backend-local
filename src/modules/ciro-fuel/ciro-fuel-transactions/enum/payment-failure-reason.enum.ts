/** Why a fuel payment ended FAILED. None of these is retried. */
export enum PaymentFailureReason {
  INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
  /** The owner's ledger account is frozen. */
  WALLET_FROZEN = 'WALLET_FROZEN',
  /** The ledger refused the posting as invalid; needs ops attention. */
  LEDGER_REJECTED = 'LEDGER_REJECTED',
  INVALID_AMOUNT = 'INVALID_AMOUNT',
  /** Claimed more than the configured maximum number of times. */
  MAX_ATTEMPTS = 'MAX_ATTEMPTS',
  /**
   * No real card transfer provider can pay the station. Refused before the
   * wallet was charged.
   */
  TRANSFER_UNAVAILABLE = 'TRANSFER_UNAVAILABLE',
}
