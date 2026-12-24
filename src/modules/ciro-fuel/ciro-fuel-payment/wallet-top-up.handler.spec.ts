import { ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import {
  AccountFrozenError,
  InsufficientBalanceError,
  LedgerInvariantError,
} from '../../wallet/ledger.errors';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';
import { WalletTopUpHandler } from './wallet-top-up.handler';

const frozenAnswer = {
  message: 'This wallet is frozen while the account is a linked child',
  error: 'ACCOUNT_FROZEN',
};

describe('WalletTopUpHandler', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  const payment = {
    _id: 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c',
    user: '507f1f77bcf86cd799439011',
    amountHalalas: 1250,
  } as unknown as PaymentDocument;
  let wallet: {
    findUserWallet: jest.Mock;
    getSystemAccount: jest.Mock;
    getOrCreateUserWallet: jest.Mock;
    transfer: jest.Mock;
  };
  let registry: PaymentHandlerRegistry;
  let handler: WalletTopUpHandler;

  beforeEach(() => {
    wallet = {
      findUserWallet: jest
        .fn()
        .mockResolvedValue({ _id: 'owner-wallet', frozen: false }),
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

  describe('canStart', () => {
    it('lets a user whose wallet is not frozen start a top-up', async () => {
      await expect(handler.canStart('user-1')).resolves.toBeUndefined();
      expect(wallet.findUserWallet).toHaveBeenCalledWith('user-1');
    });

    it('lets a user with no wallet yet start a top-up', async () => {
      wallet.findUserWallet.mockResolvedValue(null);

      await expect(handler.canStart('user-1')).resolves.toBeUndefined();
    });

    it('refuses a frozen wallet with 409 ACCOUNT_FROZEN, before any money moves', async () => {
      wallet.findUserWallet.mockResolvedValue({
        _id: 'owner-wallet',
        frozen: true,
      });

      const error = await handler.canStart('user-1').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(frozenAnswer);
      expect(wallet.transfer).not.toHaveBeenCalled();
    });
  });

  describe('onPaid', () => {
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

    it('refuses a frozen wallet, so the payment goes to review at once', async () => {
      wallet.transfer.mockRejectedValue(
        new AccountFrozenError(new Types.ObjectId()),
      );

      const error = await handler
        .onPaid(payment, session)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PaymentHandlerRefusal);
      expect(error).toMatchObject({
        code: 'ACCOUNT_FROZEN',
        message: frozenAnswer.message,
      });
    });

    it('refuses a ledger invariant error, which a retry cannot fix', async () => {
      wallet.transfer.mockRejectedValue(
        new LedgerInvariantError('Missing ledger account'),
      );

      const error = await handler
        .onPaid(payment, session)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PaymentHandlerRefusal);
      expect(error).toMatchObject({
        code: 'LEDGER_INVARIANT',
        message: 'Missing ledger account',
      });
    });

    it('passes any other error on, so crediting is retried', async () => {
      wallet.transfer.mockRejectedValue(new Error('write conflict'));

      const error = await handler
        .onPaid(payment, session)
        .catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(PaymentHandlerRefusal);
      expect(error).toEqual(new Error('write conflict'));
    });
  });

  describe('onRefunded', () => {
    it('takes the refund back out of the wallet in the given session', async () => {
      await handler.onRefunded(payment, 500, 'refund-ref-1', session);

      expect(wallet.findUserWallet).toHaveBeenCalledWith(payment.user, session);
      expect(wallet.transfer).toHaveBeenCalledWith(
        {
          type: EntryType.TOP_UP_REFUND,
          fromAccountId: 'owner-wallet',
          toAccountId: 'settlement-account',
          amountHalalas: 500,
          idempotencyKey: `top-up-refund:${payment._id}:refund-ref-1`,
          initiator: { kind: 'system' },
        },
        session,
      );
    });

    it('answers 409 INSUFFICIENT_BALANCE when the wallet holds less', async () => {
      wallet.transfer.mockRejectedValue(
        new InsufficientBalanceError(new Types.ObjectId()),
      );

      const error = await handler
        .onRefunded(payment, 500, 'refund-ref-1', session)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual({
        message: 'The wallet holds less than the refunded amount',
        error: 'INSUFFICIENT_BALANCE',
      });
    });

    it('answers 409 INSUFFICIENT_BALANCE when the user has no wallet', async () => {
      wallet.findUserWallet.mockResolvedValue(null);

      const error = await handler
        .onRefunded(payment, 500, 'refund-ref-1', session)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        error: 'INSUFFICIENT_BALANCE',
      });
      expect(wallet.transfer).not.toHaveBeenCalled();
    });

    it('answers 409 ACCOUNT_FROZEN for a frozen wallet', async () => {
      wallet.transfer.mockRejectedValue(
        new AccountFrozenError(new Types.ObjectId()),
      );

      const error = await handler
        .onRefunded(payment, 500, 'refund-ref-1', session)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(frozenAnswer);
    });
  });
});
