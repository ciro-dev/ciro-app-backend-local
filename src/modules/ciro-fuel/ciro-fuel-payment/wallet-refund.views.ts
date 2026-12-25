import { Types } from 'mongoose';
import type { User } from '../../users/schemas/user.schema';
import {
  WalletRefundRequestDocument,
  WalletRefundStatus,
} from './schemas/wallet-refund-request.schema';
import { settledHalalas } from './wallet-refunds.service';

/** What the user sees of their own refund request. */
export function toWalletRefundView(request: WalletRefundRequestDocument) {
  return {
    id: request._id.toString(),
    status: request.status,
    amountHalalas: request.amountHalalas,
    refundedHalalas: settledHalalas(request),
    canCancel: request.status === WalletRefundStatus.PENDING,
    requestedAt: request.createdAt,
    startedAt: request.startedAt ?? null,
    completedAt: request.completedAt ?? null,
    cancelledAt: request.cancelledAt ?? null,
  };
}

/** Only the list loads the user, so the other answers carry the id alone. */
function userOf(request: WalletRefundRequestDocument) {
  if (request.user instanceof Types.ObjectId) {
    return { userId: request.user.toString() };
  }
  const user = request.user as User & { _id: Types.ObjectId };
  return {
    userId: user._id.toString(),
    userName: user.name,
    phoneNumber: user.phoneNumber,
  };
}

/** What staff see: who to pay, and how to pay each line back. */
export function toAdminWalletRefundView(request: WalletRefundRequestDocument) {
  return {
    ...toWalletRefundView(request),
    ...userOf(request),
    lines: request.lines.map((line) => ({
      id: line._id.toString(),
      kind: line.kind,
      paymentId: line.paymentId,
      orderId: line.orderId,
      providerTransactionId: line.providerTransactionId,
      amountHalalas: line.amountHalalas,
      settledHalalas: line.settledHalalas,
      remainingHalalas: line.amountHalalas - line.settledHalalas,
      bankTransfers: line.bankTransfers.map((transfer) => ({
        reference: transfer.reference,
        amountHalalas: transfer.amountHalalas,
        note: transfer.note,
        recordedAt: transfer.recordedAt,
      })),
    })),
  };
}
