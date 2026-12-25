import { BadRequestException, HttpException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AccountDeletionService } from './account-deletion.service';

describe('AccountDeletionService', () => {
  const userId = new Types.ObjectId().toString();
  const caller = {
    userId,
    phoneNumber: '+966501234567',
    sessionId: 's1',
    deviceType: 'phone' as const,
  };
  const session = { id: 'session' };
  const walletId = new Types.ObjectId();
  let order: string[];
  let deletions: Record<string, jest.Mock>;
  let cleanup: Record<string, jest.Mock>;
  let users: Record<string, jest.Mock>;
  let auth: Record<string, jest.Mock>;
  let wallet: Record<string, jest.Mock>;
  let refunds: Record<string, jest.Mock>;
  let payments: Record<string, jest.Mock>;
  let fuel: Record<string, jest.Mock>;
  let familyAccess: Record<string, jest.Mock>;
  let family: Record<string, jest.Mock>;
  let subscriptions: Record<string, jest.Mock>;
  let service: AccountDeletionService;

  /** A mock that notes when it ran. */
  const step = (name: string, result?: unknown) =>
    jest.fn(() => {
      order.push(name);
      return Promise.resolve(result);
    });

  beforeEach(() => {
    order = [];
    deletions = { create: step('record') };
    cleanup = { enqueue: step('enqueue') };
    users = {
      findById: jest.fn().mockResolvedValue({
        phoneNumber: '+966501234567',
        avatarUrl: '/uploads/avatars/a.jpg',
      }),
      anonymize: step('anonymize'),
    };
    auth = {
      assertPhoneCanDeleteAccount: jest.fn(),
      sendAccountDeletionOtp: jest
        .fn()
        .mockResolvedValue({ message: 'OTP sent successfully' }),
      useAccountDeletionOtp: step('code'),
      endAllAccess: step('end access'),
    };
    wallet = {
      runInTransaction: jest.fn((fn: (s: unknown) => unknown) => fn(session)),
      getOrCreateUserWallet: jest
        .fn()
        .mockResolvedValue({ _id: walletId, balanceHalalas: 0 }),
      setFrozen: step('freeze'),
    };
    refunds = {
      balanceHalalas: jest.fn().mockResolvedValue(0),
      hasOpenRequest: jest.fn().mockResolvedValue(false),
      latest: jest.fn().mockResolvedValue(null),
      request: jest.fn().mockResolvedValue({ id: 'refund' }),
      cancel: jest.fn().mockResolvedValue({ id: 'refund' }),
    };
    payments = { hasUnsettledMoney: jest.fn().mockResolvedValue(false) };
    fuel = {
      findOpenWork: jest
        .fn()
        .mockResolvedValue({ session: false, payment: false }),
    };
    familyAccess = { countActiveChildren: jest.fn().mockResolvedValue(0) };
    family = {
      cancelLinkCode: step('link code'),
      handleAccountDeletion: step('unlink', { unlinked: false }),
    };
    subscriptions = {
      getBalance: jest.fn().mockResolvedValue({ balanceUnits: 3600 }),
    };
    service = new AccountDeletionService(
      deletions as never,
      cleanup as never,
      users as never,
      auth as never,
      wallet as never,
      refunds as never,
      payments as never,
      fuel as never,
      familyAccess as never,
      family as never,
      subscriptions as never,
    );
  });

  /** The answer of a request that must be refused. */
  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpException);
    return {
      status: (error as HttpException).getStatus(),
      body: (error as HttpException).getResponse(),
    };
  };
  const blockedBy = (...blockers: string[]) => ({
    status: 409,
    body: {
      error: 'ACCOUNT_DELETION_BLOCKED',
      message: 'The account cannot be deleted yet',
      data: { blockers },
    },
  });

  const OTHER_BLOCKERS: [string, () => void][] = [
    [
      'ACCOUNT_IS_PARENT',
      () => familyAccess.countActiveChildren.mockResolvedValue(1),
    ],
    ['PAYMENT_OPEN', () => payments.hasUnsettledMoney.mockResolvedValue(true)],
    [
      'FUEL_SESSION_ACTIVE',
      () =>
        fuel.findOpenWork.mockResolvedValue({ session: true, payment: false }),
    ],
    [
      'FUEL_PAYMENT_OPEN',
      () =>
        fuel.findOpenWork.mockResolvedValue({ session: false, payment: true }),
    ],
  ];
  const WALLET_BLOCKERS: [string, () => void][] = [
    ['WALLET_NOT_EMPTY', () => refunds.balanceHalalas.mockResolvedValue(500)],
    [
      'REFUND_IN_PROGRESS',
      () => refunds.hasOpenRequest.mockResolvedValue(true),
    ],
  ];

  describe.each([...WALLET_BLOCKERS, ...OTHER_BLOCKERS])(
    'blocked by %s',
    (blocker, block) => {
      it('sends no code, deletes nothing, and uses up no code', async () => {
        block();

        expect(await refusal(service.sendOtp(caller))).toEqual(
          blockedBy(blocker),
        );
        expect(await refusal(service.confirm(caller, '123456'))).toEqual(
          blockedBy(blocker),
        );

        expect(auth.sendAccountDeletionOtp).not.toHaveBeenCalled();
        expect(order).toEqual([]);
        expect((await service.state(caller)).blockers).toEqual([blocker]);
      });
    },
  );

  it('names every blocker at once', async () => {
    for (const [, block] of [...WALLET_BLOCKERS, ...OTHER_BLOCKERS]) block();
    fuel.findOpenWork.mockResolvedValue({ session: true, payment: true });

    expect(await refusal(service.sendOtp(caller))).toEqual(
      blockedBy(
        'WALLET_NOT_EMPTY',
        'REFUND_IN_PROGRESS',
        'ACCOUNT_IS_PARENT',
        'PAYMENT_OPEN',
        'FUEL_SESSION_ACTIVE',
        'FUEL_PAYMENT_OPEN',
      ),
    );
  });

  describe('refund', () => {
    it('is not stopped by the money it is for', async () => {
      for (const [, block] of WALLET_BLOCKERS) block();

      await expect(service.requestRefund(caller)).resolves.toEqual({
        id: 'refund',
      });
      expect(refunds.request).toHaveBeenCalledWith(userId);
    });

    it.each(OTHER_BLOCKERS)('is refused by %s', async (blocker, block) => {
      block();

      expect(await refusal(service.requestRefund(caller))).toEqual(
        blockedBy(blocker),
      );
      expect(refunds.request).not.toHaveBeenCalled();
    });
  });

  describe('confirm', () => {
    it('closes the account in order: code, family, wallet and profile, access, cleanup', async () => {
      await service.confirm(caller, '123456');

      expect(order).toEqual([
        'code',
        'link code',
        'unlink',
        'freeze',
        'record',
        'anonymize',
        'end access',
        'enqueue',
      ]);
      expect(wallet.setFrozen).toHaveBeenCalledWith(walletId, true, session);
      expect(deletions.create).toHaveBeenCalledWith(
        {
          userId,
          phoneNumber: '+966501234567',
          avatarUrl: '/uploads/avatars/a.jpg',
          deletedAt: expect.any(Date) as Date,
        },
        session,
      );
      expect(users.anonymize).toHaveBeenCalledWith(
        userId,
        expect.any(Date),
        session,
      );
    });

    it('changes nothing when the code is wrong', async () => {
      auth.useAccountDeletionOtp.mockRejectedValue(
        new BadRequestException('Invalid or expired OTP'),
      );

      expect(await refusal(service.confirm(caller, '000000'))).toMatchObject({
        status: 400,
      });
      expect(order).toEqual([]);
    });

    it('checks the wallet again inside the transaction', async () => {
      wallet.getOrCreateUserWallet.mockResolvedValue({
        _id: walletId,
        balanceHalalas: 100,
      });

      expect(await refusal(service.confirm(caller, '123456'))).toEqual(
        blockedBy('WALLET_NOT_EMPTY'),
      );
      expect(users.anonymize).not.toHaveBeenCalled();
      expect(auth.endAllAccess).not.toHaveBeenCalled();
    });

    it('checks for a refund request again inside the transaction', async () => {
      refunds.hasOpenRequest
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      expect(await refusal(service.confirm(caller, '123456'))).toEqual(
        blockedBy('REFUND_IN_PROGRESS'),
      );
      expect(users.anonymize).not.toHaveBeenCalled();
    });

    it('answers 404 when another request deleted the account first', async () => {
      users.findById.mockResolvedValue(null);

      expect(await refusal(service.confirm(caller, '123456'))).toMatchObject({
        status: 404,
      });
      expect(deletions.create).not.toHaveBeenCalled();
    });

    it('succeeds once the account is closed, even when signing out or queueing fails', async () => {
      auth.endAllAccess.mockRejectedValue(new Error('Redis is down'));
      cleanup.enqueue.mockRejectedValue(new Error('Redis is down'));

      await expect(service.confirm(caller, '123456')).resolves.toBeUndefined();
      expect(cleanup.enqueue).toHaveBeenCalledWith(userId);
    });
  });

  it('refuses a watch on every route', async () => {
    auth.assertPhoneCanDeleteAccount.mockImplementation(() => {
      throw new BadRequestException(
        'The account can only be deleted from the phone',
      );
    });
    const routes = [
      () => service.state(caller),
      () => service.requestRefund(caller),
      () => Promise.resolve().then(() => service.cancelRefund(caller)),
      () => service.sendOtp(caller),
      () => service.confirm(caller, '123456'),
    ];

    for (const route of routes) {
      expect(await refusal(route())).toMatchObject({ status: 400 });
    }
    expect(refunds.cancel).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('shows what is lost with the account', async () => {
    refunds.balanceHalalas.mockResolvedValue(2_550);

    await expect(service.state(caller)).resolves.toEqual({
      blockers: ['WALLET_NOT_EMPTY'],
      balanceHalalas: 2_550,
      refund: null,
      translationSeconds: 3_600,
    });
  });
});
