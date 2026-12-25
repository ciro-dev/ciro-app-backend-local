import { PaymentHandlerRefusal } from './payment-handler';
import type { PaymentDocument } from './schemas/payment.schema';

/** The provider whose purchases only it can refund (`ApplePaymentProvider`). */
const APPLE = 'apple';

/**
 * Money arrived for an account that its user deleted. It is never credited:
 * nobody could use it. The payment goes to review, and the message tells the
 * person reviewing it how the money gets back.
 */
export function deletedAccountRefusal(
  payment: PaymentDocument,
): PaymentHandlerRefusal {
  return new PaymentHandlerRefusal(
    'ACCOUNT_DELETED',
    payment.provider === APPLE
      ? 'The user deleted their account. Only Apple can refund this purchase; its REFUND notification closes the payment'
      : "The user deleted their account. Refund it in full in the provider's dashboard, then record the refund",
  );
}
