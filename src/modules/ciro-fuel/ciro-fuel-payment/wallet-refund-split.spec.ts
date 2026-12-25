import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import { splitRefund } from './wallet-refund-split';

const topUp = (
  id: string,
  amountHalalas: number,
  refunds: { amountHalalas: number; reversedAt?: Date }[] = [],
) =>
  ({
    _id: id,
    orderId: `order-${id}`,
    providerTransactionId: `gateway-${id}`,
    amountHalalas,
    refunds,
  }) as unknown as PaymentDocument;

describe('splitRefund', () => {
  it('takes the top-ups in the order given, and stops when the amount is covered', () => {
    expect(
      splitRefund(3000, [
        topUp('new', 2000),
        topUp('mid', 5000),
        topUp('old', 1000),
      ]),
    ).toEqual([
      {
        kind: 'card',
        paymentId: 'new',
        orderId: 'order-new',
        providerTransactionId: 'gateway-new',
        amountHalalas: 2000,
      },
      expect.objectContaining({ paymentId: 'mid', amountHalalas: 1000 }),
    ]);
  });

  it('leaves out what was already refunded, but not a reversed refund', () => {
    expect(
      splitRefund(3000, [
        topUp('partly', 2000, [{ amountHalalas: 1500 }]),
        topUp('fully', 1000, [{ amountHalalas: 1000 }]),
        topUp('reversed', 4000, [
          { amountHalalas: 4000, reversedAt: new Date() },
        ]),
      ]),
    ).toEqual([
      expect.objectContaining({ paymentId: 'partly', amountHalalas: 500 }),
      expect.objectContaining({ paymentId: 'reversed', amountHalalas: 2500 }),
    ]);
  });

  it('puts what no top-up covers on one bank transfer line', () => {
    expect(splitRefund(3000, [topUp('only', 1000)])).toEqual([
      expect.objectContaining({ kind: 'card', amountHalalas: 1000 }),
      { kind: 'bank_transfer', amountHalalas: 2000 },
    ]);
    expect(splitRefund(700, [])).toEqual([
      { kind: 'bank_transfer', amountHalalas: 700 },
    ]);
  });
});
