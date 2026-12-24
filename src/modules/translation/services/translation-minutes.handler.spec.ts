import { Types, type ClientSession } from 'mongoose';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import type { ServiceProductsService } from '../../subscriptions/service-products.service';
import type { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { LedgerInvariantError } from '../../wallet/ledger.errors';
import type { WalletService } from '../../wallet/wallet.service';
import { TranslationMinutesHandler } from './translation-minutes.handler';

describe('TranslationMinutesHandler', () => {
  const session = {} as ClientSession;
  const funds = new Types.ObjectId();
  const revenue = new Types.ObjectId();
  const payment = {
    _id: '4b1f5f0e-6c0a-4b0e-9d0a-0f4c2f1f7c11',
    user: new Types.ObjectId(),
    referenceId: 'p1',
    amountHalalas: 1500,
  } as unknown as PaymentDocument;

  let findForService: jest.Mock;
  let grant: jest.Mock;
  let transfer: jest.Mock;
  let registry: PaymentHandlerRegistry;
  let handler: TranslationMinutesHandler;

  beforeEach(() => {
    findForService = jest.fn().mockResolvedValue({ units: 3600, active: true });
    grant = jest.fn().mockResolvedValue({ balanceUnits: 3600 });
    transfer = jest.fn().mockResolvedValue(undefined);
    registry = new PaymentHandlerRegistry();
    handler = new TranslationMinutesHandler(
      registry,
      { findForService } as unknown as ServiceProductsService,
      { grant } as unknown as SubscriptionsService,
      {
        transfer,
        getSystemAccount: (code: string) =>
          Promise.resolve(code === 'translation_revenue' ? revenue : undefined),
      } as unknown as WalletService,
    );
  });

  it('registers itself, with no default provider', () => {
    handler.onModuleInit();
    expect(registry.get('translation_minutes')).toBe(handler);
    expect(registry.get('translation_minutes')?.defaultProvider).toBe(
      undefined,
    );
  });

  it('adds the minutes and posts the sale, in the transaction of the payment', async () => {
    await handler.onPaid(payment, session, funds);
    expect(findForService).toHaveBeenCalledWith('p1', 'translation');
    expect(grant.mock.calls).toEqual([
      [
        {
          userId: payment.user,
          service: 'translation',
          units: 3600,
          reason: 'purchase',
          idempotencyKey: `purchase:${payment._id}`,
          paymentId: payment._id,
        },
        session,
      ],
    ]);
    expect(transfer.mock.calls).toEqual([
      [
        {
          type: 'purchase',
          fromAccountId: funds,
          toAccountId: revenue,
          amountHalalas: 1500,
          idempotencyKey: `translation-minutes:${payment._id}`,
          initiator: { kind: 'system' },
        },
        session,
      ],
    ]);
  });

  it('still adds the minutes of a package that was turned off since', async () => {
    findForService.mockResolvedValue({ units: 3600, active: false });
    await handler.onPaid(payment, session, funds);
    expect(grant).toHaveBeenCalled();
  });

  it('sends a payment for an unknown package to review', async () => {
    findForService.mockResolvedValue(null);
    await expect(handler.onPaid(payment, session, funds)).rejects.toThrow(
      PaymentHandlerRefusal,
    );
    expect(grant).not.toHaveBeenCalled();
  });

  it('sends a ledger that refuses to review, and lets other failures retry', async () => {
    transfer.mockRejectedValueOnce(new LedgerInvariantError('refused'));
    await expect(handler.onPaid(payment, session, funds)).rejects.toMatchObject(
      { code: 'LEDGER_INVARIANT' },
    );
    transfer.mockRejectedValueOnce(new Error('MongoDB is down'));
    await expect(handler.onPaid(payment, session, funds)).rejects.toThrow(
      'MongoDB is down',
    );
  });

  it('starts only for a package that is for sale', async () => {
    await expect(handler.canStart('u1', 'p1')).resolves.toBeUndefined();
    await expect(handler.canStart('u1')).rejects.toMatchObject({ status: 404 });
    findForService.mockResolvedValue({ units: 3600, active: false });
    await expect(handler.canStart('u1', 'p1')).rejects.toMatchObject({
      status: 404,
    });
  });
});
