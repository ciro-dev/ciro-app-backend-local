import { refundedHalalas } from '../../payments/payment-refunds.service';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import type { NewWalletRefundLine } from './wallet-refunds.repository';

/**
 * Splits a balance over the user's completed top-ups, in the order given,
 * each up to what is not refunded yet. What no top-up covers, such as a
 * balance moved from the old fuel wallet, becomes one bank transfer line.
 */
export function splitRefund(
  amountHalalas: number,
  topUps: PaymentDocument[],
): NewWalletRefundLine[] {
  const lines: NewWalletRefundLine[] = [];
  let left = amountHalalas;
  for (const payment of topUps) {
    if (left === 0) break;
    const amount = Math.min(
      left,
      payment.amountHalalas - refundedHalalas(payment),
    );
    if (amount <= 0) continue;
    lines.push({
      kind: 'card',
      paymentId: payment._id,
      orderId: payment.orderId,
      providerTransactionId: payment.providerTransactionId,
      amountHalalas: amount,
    });
    left -= amount;
  }
  if (left > 0) lines.push({ kind: 'bank_transfer', amountHalalas: left });
  return lines;
}
