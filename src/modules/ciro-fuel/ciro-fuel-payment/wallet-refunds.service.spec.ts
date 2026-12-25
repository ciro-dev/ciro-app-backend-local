import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import type { PushService } from '../../notifications/push.service';
import type { PaymentsService } from '../../payments/payments.service';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import type { WalletService } from '../../wallet/wallet.service';
import {
  WalletRefundRequestDocument,
  WalletRefundStatus,
} from './schemas/wallet-refund-request.schema';
import type { NewWalletRefundRequest } from './wallet-refunds.repository';
import type { WalletRefundsRepository } from './wallet-refunds.repository';
import { settledHalalas, WalletRefundsService } from './wallet-refunds.service';

const userId = '507f1f77bcf86cd799439011';

const errorBody = async (p: Promise<unknown>) => {
  const error: unknown = await p.then(
    () => null,
    (e: unknown) => e,
  );
  return (error as { getResponse?: () => unknown } | null)?.getResponse?.();
};

describe('WalletRefundsService', () => {
  const session = { id: 'session' } as unknown as ClientSession;
  const walletId = new Types.ObjectId();
  const systemAccounts: Record<string, Types.ObjectId> = {
    wallet_refund_holding: new Types.ObjectId(),
    bank_payouts: new Types.ObjectId(),
  };
  const holdingId = systemAccounts.wallet_refund_holding;
  let account: {
    _id: Types.ObjectId;
    balanceHalalas: number;
    frozen: boolean;
  };
  let requests: Record<string, jest.Mock>;
  let wallet: Record<string, jest.Mock>;
  let payments: { completedPayments: jest.Mock };
  let alert: jest.Mock;
  let push: { sendToUser: jest.Mock };
  let service: WalletRefundsService;

  /** An open request of 3000: 2000 to a card, 1000 by bank transfer. */
  const openRequest = (overrides: Record<string, unknown> = {}) =>
    ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(userId),
      amountHalalas: 3000,
      status: WalletRefundStatus.PENDING,
      open: true,
      lines: [
        {
          _id: new Types.ObjectId(),
          kind: 'card',
          paymentId: 'payment-1',
          amountHalalas: 2000,
          settledHalalas: 0,
          bankTransfers: [],
        },
        {
          _id: new Types.ObjectId(),
          kind: 'bank_transfer',
          amountHalalas: 1000,
          settledHalalas: 0,
          bankTransfers: [],
        },
      ],
      save: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    }) as unknown as WalletRefundRequestDocument & { save: jest.Mock };

  beforeEach(() => {
    account = { _id: walletId, balanceHalalas: 3000, frozen: false };
    requests = {
      findOpen: jest.fn().mockResolvedValue(null),
      findById: jest.fn().mockResolvedValue(null),
      findOpenForPayment: jest.fn().mockResolvedValue(null),
      create: jest.fn((input: NewWalletRefundRequest) =>
        Promise.resolve({ _id: input.id, ...input }),
      ),
      list: jest.fn().mockResolvedValue([]),
      markCancelled: jest.fn(),
      markStarted: jest.fn().mockResolvedValue(null),
      claimNotification: jest.fn().mockResolvedValue(null),
    };
    wallet = {
      runInTransaction: jest.fn(
        (fn: (session: ClientSession) => Promise<unknown>) => fn(session),
      ),
      getSystemAccount: jest.fn((code: string) =>
        Promise.resolve(systemAccounts[code]),
      ),
      findUserWallet: jest.fn(() => Promise.resolve(account)),
      getOrCreateUserWallet: jest.fn(() => Promise.resolve(account)),
      setFrozen: jest.fn().mockResolvedValue(undefined),
      transfer: jest.fn().mockResolvedValue({}),
    };
    payments = {
      completedPayments: jest.fn().mockResolvedValue([
        {
          _id: 'payment-1',
          orderId: 'order-1',
          providerTransactionId: 'gateway-1',
          amountHalalas: 2000,
          refunds: [],
        },
      ]),
    };
    alert = jest.fn().mockResolvedValue(undefined);
    push = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    service = new WalletRefundsService(
      requests as unknown as WalletRefundsRepository,
      wallet as unknown as WalletService,
      payments as unknown as PaymentsService,
      { alert } as unknown as OpsAlertService,
      push as unknown as PushService,
    );
  });

  describe('request', () => {
    it('holds the whole balance and splits it over the top-ups, in one transaction', async () => {
      const request = await service.request(userId);

      expect(payments.completedPayments).toHaveBeenCalledWith(
        userId,
        'wallet_top_up',
        session,
      );
      expect(requests.create).toHaveBeenCalledWith(
        {
          id: request._id,
          userId,
          amountHalalas: 3000,
          lines: [
            expect.objectContaining({
              kind: 'card',
              paymentId: 'payment-1',
              amountHalalas: 2000,
            }),
            { kind: 'bank_transfer', amountHalalas: 1000 },
          ],
        },
        session,
      );
      expect(wallet.transfer).toHaveBeenCalledTimes(1);
      expect(wallet.transfer).toHaveBeenCalledWith(
        {
          type: EntryType.WALLET_REFUND_HOLD,
          fromAccountId: walletId,
          toAccountId: holdingId,
          amountHalalas: 3000,
          idempotencyKey: `wallet-refund-hold:${request._id.toString()}`,
          initiator: { kind: 'system' },
        },
        session,
      );
      expect(wallet.setFrozen).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledWith(
        'WALLET_REFUND_REQUESTED',
        expect.any(String),
        expect.objectContaining({ amountHalalas: 3000, lines: 2 }),
      );
    });

    it('answers a repeat with the open request, and moves no money', async () => {
      const open = openRequest();
      requests.findOpen.mockResolvedValue(open);

      await expect(service.request(userId)).resolves.toBe(open);
      expect(wallet.transfer).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
    });

    it('answers with the other request when two arrive together', async () => {
      const open = openRequest();
      requests.create.mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), {
          code: 11000,
          keyPattern: { user: 1 },
        }),
      );
      requests.findOpen.mockResolvedValueOnce(null).mockResolvedValueOnce(open);

      await expect(service.request(userId)).resolves.toBe(open);
      expect(alert).not.toHaveBeenCalled();
    });

    it.each([
      ['an empty wallet', { balanceHalalas: 0 }],
      ['no wallet', null],
    ])('answers 409 WALLET_EMPTY for %s', async (_why, change) => {
      wallet.findUserWallet.mockResolvedValue(
        change && { ...account, ...change },
      );

      expect(await errorBody(service.request(userId))).toMatchObject({
        error: 'WALLET_EMPTY',
      });
      expect(requests.create).not.toHaveBeenCalled();
    });

    it("opens a linked child's frozen wallet for the hold only", async () => {
      account.frozen = true;

      await service.request(userId);

      expect(wallet.setFrozen.mock.calls).toEqual([
        [walletId, false, session],
        [walletId, true, session],
      ]);
      expect(wallet.setFrozen.mock.invocationCallOrder[0]).toBeLessThan(
        wallet.transfer.mock.invocationCallOrder[0],
      );
      expect(wallet.transfer.mock.invocationCallOrder[0]).toBeLessThan(
        wallet.setFrozen.mock.invocationCallOrder[1],
      );
    });
  });

  describe('cancel', () => {
    it('returns the held money to the wallet', async () => {
      const open = openRequest();
      requests.findOpen.mockResolvedValue(open);
      requests.markCancelled.mockResolvedValue(open);

      await service.cancel(userId);

      expect(wallet.transfer).toHaveBeenCalledWith(
        {
          type: EntryType.WALLET_REFUND_RELEASE,
          fromAccountId: holdingId,
          toAccountId: walletId,
          amountHalalas: 3000,
          idempotencyKey: `wallet-refund-release:${open._id.toString()}`,
          initiator: { kind: 'system' },
        },
        session,
      );
    });

    it('answers 404 without an open request, and 409 once staff started it', async () => {
      expect(await errorBody(service.cancel(userId))).toMatchObject({
        error: 'REFUND_NOT_FOUND',
      });

      requests.findOpen.mockResolvedValue(openRequest());
      requests.markCancelled.mockResolvedValue(null);
      expect(await errorBody(service.cancel(userId))).toMatchObject({
        error: 'REFUND_ALREADY_STARTED',
      });
      expect(wallet.transfer).not.toHaveBeenCalled();
    });
  });

  describe('start', () => {
    it('starts a request once, and answers a repeat', async () => {
      const started = openRequest({ status: WalletRefundStatus.PROCESSING });
      requests.markStarted.mockResolvedValueOnce(started);
      await expect(service.start('id')).resolves.toBe(started);

      requests.findById.mockResolvedValue(started);
      await expect(service.start('id')).resolves.toBe(started);
    });

    it('answers 404 for an unknown request and 409 for a closed one', async () => {
      expect(await errorBody(service.start('id'))).toMatchObject({
        error: 'REFUND_NOT_FOUND',
      });

      requests.findById.mockResolvedValue(
        openRequest({ status: WalletRefundStatus.CANCELLED, open: false }),
      );
      expect(await errorBody(service.start('id'))).toMatchObject({
        error: 'REFUND_CLOSED',
      });
    });
  });

  describe('recordBankTransfer', () => {
    const transferFor = (
      request: WalletRefundRequestDocument,
      line: number,
      amountHalalas: number,
      reference = 'bank-1',
    ) => ({
      lineId: request.lines[line]._id.toString(),
      amountHalalas,
      reference,
    });

    it('moves the money out of the holding account and settles the line', async () => {
      const request = openRequest();
      requests.findById.mockResolvedValue(request);
      const transfer = transferFor(request, 1, 1000);

      await service.recordBankTransfer(request._id.toString(), transfer);

      expect(wallet.transfer).toHaveBeenCalledWith(
        {
          type: EntryType.WALLET_BANK_REFUND,
          fromAccountId: holdingId,
          toAccountId: systemAccounts.bank_payouts,
          amountHalalas: 1000,
          idempotencyKey: `wallet-bank-refund:${request._id.toString()}:${transfer.lineId}:bank-1`,
          initiator: { kind: 'system' },
        },
        session,
      );
      expect(request.lines[1].settledHalalas).toBe(1000);
      expect(request.lines[1].bankTransfers).toHaveLength(1);
      expect(request.save).toHaveBeenCalledWith({ session });
      // Nobody called start: the recorded transfer counts as the start.
      expect(request.status).toBe(WalletRefundStatus.PROCESSING);
      expect(request.open).toBe(true);
    });

    it('also pays back a card line, which the provider may refuse to refund', async () => {
      const request = openRequest();
      requests.findById.mockResolvedValue(request);

      await service.recordBankTransfer(
        request._id.toString(),
        transferFor(request, 0, 2000),
      );

      expect(request.lines[0].settledHalalas).toBe(2000);
    });

    it('keeps the line open after a smaller amount, and completes on the rest', async () => {
      const request = openRequest();
      request.lines[0].settledHalalas = 2000;
      requests.findById.mockResolvedValue(request);
      const id = request._id.toString();

      await service.recordBankTransfer(id, transferFor(request, 1, 400, 'a'));
      expect(request.open).toBe(true);
      expect(settledHalalas(request)).toBe(2400);

      await service.recordBankTransfer(id, transferFor(request, 1, 600, 'b'));
      expect(request.open).toBe(false);
      expect(request.status).toBe(WalletRefundStatus.COMPLETED);
      expect(request.completedAt).toBeInstanceOf(Date);
      expect(settledHalalas(request)).toBe(3000);
    });

    it('records the same reference on the same line once', async () => {
      const request = openRequest();
      requests.findById.mockResolvedValue(request);
      const id = request._id.toString();

      await service.recordBankTransfer(id, transferFor(request, 1, 400));
      await service.recordBankTransfer(id, transferFor(request, 1, 400));

      expect(wallet.transfer).toHaveBeenCalledTimes(1);
      expect(request.lines[1].settledHalalas).toBe(400);
    });

    it('refuses more than the line still owes', async () => {
      const request = openRequest();
      requests.findById.mockResolvedValue(request);

      expect(
        await errorBody(
          service.recordBankTransfer(
            request._id.toString(),
            transferFor(request, 1, 1001),
          ),
        ),
      ).toMatchObject({
        error: 'REFUND_EXCEEDS_REQUEST',
        data: { remainingHalalas: 1000 },
      });
      expect(wallet.transfer).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown line and 409 for a closed request', async () => {
      const request = openRequest({ open: false, status: 'cancelled' });
      requests.findById.mockResolvedValue(request);
      const id = request._id.toString();

      expect(
        await errorBody(
          service.recordBankTransfer(id, {
            ...transferFor(request, 1, 100),
            lineId: new Types.ObjectId().toString(),
          }),
        ),
      ).toMatchObject({ error: 'REFUND_LINE_NOT_FOUND' });
      expect(
        await errorBody(
          service.recordBankTransfer(id, transferFor(request, 1, 100)),
        ),
      ).toMatchObject({ error: 'REFUND_CLOSED' });
    });
  });

  describe('claimCardRefund', () => {
    it('answers null when no open request holds money for the top-up', async () => {
      await expect(
        service.claimCardRefund('payment-1', 500, session),
      ).resolves.toBeNull();
    });

    it('settles the line and answers the holding account', async () => {
      const request = openRequest();
      requests.findOpenForPayment.mockResolvedValue(request);

      await expect(
        service.claimCardRefund('payment-1', 500, session),
      ).resolves.toBe(holdingId);
      expect(request.lines[0].settledHalalas).toBe(500);
      expect(request.status).toBe(WalletRefundStatus.PROCESSING);
      expect(request.save).toHaveBeenCalledWith({ session });
    });

    it('refuses more than the line still owes', async () => {
      requests.findOpenForPayment.mockResolvedValue(openRequest());

      expect(
        await errorBody(service.claimCardRefund('payment-1', 2001, session)),
      ).toMatchObject({ error: 'REFUND_EXCEEDS_REQUEST' });
    });
  });

  describe('hasOpenRequest', () => {
    it('answers whether a request is open, inside the given transaction', async () => {
      await expect(service.hasOpenRequest(userId, session)).resolves.toBe(
        false,
      );
      requests.findOpen.mockResolvedValue(openRequest());
      await expect(service.hasOpenRequest(userId, session)).resolves.toBe(true);
      expect(requests.findOpen).toHaveBeenLastCalledWith(userId, session);
    });
  });

  describe('notifyCompleted', () => {
    it('tells the user once', async () => {
      const request = openRequest();
      requests.claimNotification.mockResolvedValueOnce(request);

      await service.notifyCompleted({ paymentId: 'payment-1' });
      await service.notifyCompleted({ paymentId: 'payment-1' });

      expect(push.sendToUser).toHaveBeenCalledTimes(1);
      expect(push.sendToUser).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({
          type: 'wallet.refund_completed',
          data: { requestId: request._id.toString() },
        }),
      );
    });
  });
});
