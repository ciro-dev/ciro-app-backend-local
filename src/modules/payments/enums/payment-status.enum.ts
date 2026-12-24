export enum PaymentStatus {
  INITIATING = 'initiating',
  PENDING = 'pending',
  COMPLETED = 'completed',
  FAILED = 'failed',
  /**
   * The provider reported money that could not be settled on its own: paid
   * after the payment failed, a handler that refused, or answers that
   * disagree. A person resolves it through /admin/payments.
   */
  NEEDS_REVIEW = 'needs_review',
  /** Refunded in full in the provider's dashboard, and recorded here. */
  REFUNDED = 'refunded',
}

/** Statuses in which a payment can still complete or fail. */
export const OPEN_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.INITIATING,
  PaymentStatus.PENDING,
];

export function isOpenPaymentStatus(status: PaymentStatus): boolean {
  return OPEN_PAYMENT_STATUSES.includes(status);
}
