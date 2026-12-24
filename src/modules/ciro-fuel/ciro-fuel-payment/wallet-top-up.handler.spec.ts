import type { ClientSession } from 'mongoose';
import { PaymentHandlerRegistry } from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';
import { WalletTopUpHandler } from './wallet-top-up.handler';

describe('WalletTopUpHandler', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  const payment = {
    _id: 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c',
    user: '507f1f77bcf86cd799439011',
    amountHalalas: 1250,
  } as unknown as PaymentDocument;
  let wallet: {
    getSystemAccount: jest.Mock;
    getOrCreateUserWallet: jest.Mock;
    transfer: jest.Mock;
  };
  let registry: PaymentHandlerRegistry;
  let handler: WalletTopUpHandler;

  beforeEach(() => {
    wallet = {
      getSystemAccount: jest.fn().mockResolvedValue('settlement-account'),
      getOrCreateUserWallet: jest
        .fn()
        .mockResolvedValue({ _id: 'owner-wallet' }),
      transfer: jest.fn().mockResolvedValue({}),
    };
    registry = new PaymentHandlerRegistry();
    handler = new WalletTopUpHandler(
      registry,
      wallet as unknown as WalletService,
    );
  });

  it('registers for wallet top-ups, with EdfaPay as the default provider', () => {
    handler.onModuleInit();

    expect(registry.get('wallet_top_up')).toBe(handler);
    expect(handler.defaultProvider).toBe('edfapay');
    expect(handler.description).toBe('Ciro wallet top-up');
  });

  it('lets any user start a top-up for now', async () => {
    await expect(handler.canStart()).resolves.toBeUndefined();
  });

  it('adds the amount to the user’s wallet in the given session', async () => {
    await handler.onPaid(payment, session);

    expect(wallet.getSystemAccount).toHaveBeenCalledWith('card_settlement');
    expect(wallet.getOrCreateUserWallet).toHaveBeenCalledWith(
      payment.user,
      session,
    );
    expect(wallet.transfer).toHaveBeenCalledTimes(1);
    expect(wallet.transfer).toHaveBeenCalledWith(
      {
        type: EntryType.TOP_UP,
        fromAccountId: 'settlement-account',
        toAccountId: 'owner-wallet',
        amountHalalas: 1250,
        idempotencyKey: `edfapay-top-up:${payment._id}`,
        initiator: { kind: 'system' },
      },
      session,
    );
  });
});
