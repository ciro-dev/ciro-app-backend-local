import { Types } from 'mongoose';
import { removeAvatarFile } from '../users/avatar-storage';
import { AccountCleanupService } from './account-cleanup.service';

jest.mock('../users/avatar-storage', () => ({ removeAvatarFile: jest.fn() }));

const HOUR = 60 * 60 * 1000;

describe('AccountCleanupService', () => {
  const userId = new Types.ObjectId().toString();
  const walletId = new Types.ObjectId();
  const session = { id: 'session' };
  let deletion: {
    user: Types.ObjectId;
    phoneNumber?: string;
    avatarUrl?: string;
    deletedAt: Date;
    doneSteps: string[];
    lastError?: string;
    cleanedAt: Date | null;
  };
  let deletions: Record<string, jest.Mock>;
  let auth: Record<string, jest.Mock>;
  let family: Record<string, jest.Mock>;
  let wallet: Record<string, jest.Mock>;
  let cars: Record<string, jest.Mock>;
  let carOwnerships: Record<string, jest.Mock>;
  let reels: Record<string, jest.Mock>;
  let statuses: Record<string, jest.Mock>;
  let chat: Record<string, jest.Mock>;
  let payments: Record<string, jest.Mock>;
  let users: Record<string, jest.Mock>;
  let alerts: Record<string, jest.Mock>;
  let queue: Record<string, jest.Mock>;
  let service: AccountCleanupService;

  beforeEach(() => {
    (removeAvatarFile as jest.Mock).mockReset().mockResolvedValue(undefined);
    deletion = {
      user: new Types.ObjectId(userId),
      phoneNumber: '+966501234567',
      avatarUrl: '/uploads/avatars/a.jpg',
      deletedAt: new Date(),
      doneSteps: [],
      cleanedAt: null,
    };
    deletions = {
      findUnfinished: jest.fn(() =>
        Promise.resolve(
          deletion.cleanedAt
            ? null
            : { ...deletion, doneSteps: [...deletion.doneSteps] },
        ),
      ),
      listUnfinished: jest.fn(() => Promise.resolve([deletion])),
      markStepDone: jest.fn((_id: string, step: string) => {
        deletion.doneSteps.push(step);
        return Promise.resolve();
      }),
      saveError: jest.fn((_id: string, error: string) => {
        deletion.lastError = error;
        return Promise.resolve();
      }),
      finish: jest.fn((_id: string, now: Date) => {
        deletion.cleanedAt = now;
        return Promise.resolve();
      }),
      claimAlert: jest.fn().mockResolvedValue(true),
    };
    auth = { endAllAccess: jest.fn().mockResolvedValue(undefined) };
    family = {
      handleAccountDeletion: jest.fn().mockResolvedValue({ unlinked: false }),
    };
    wallet = {
      runInTransaction: jest.fn((fn: (s: unknown) => unknown) => fn(session)),
      getOrCreateUserWallet: jest.fn().mockResolvedValue({ _id: walletId }),
      setFrozen: jest.fn().mockResolvedValue(undefined),
    };
    cars = { removeAllOwned: jest.fn().mockResolvedValue({ left: 0 }) };
    carOwnerships = { removeUserLinks: jest.fn().mockResolvedValue(undefined) };
    reels = { deleteAllOfUser: jest.fn().mockResolvedValue(undefined) };
    statuses = { deleteAllOfUser: jest.fn().mockResolvedValue(undefined) };
    chat = { removeDeletedUser: jest.fn().mockResolvedValue(undefined) };
    payments = { forgetPayer: jest.fn().mockResolvedValue(undefined) };
    users = {
      removeFromOthersLists: jest.fn().mockResolvedValue(undefined),
      anonymize: jest.fn().mockResolvedValue(undefined),
    };
    alerts = { alert: jest.fn().mockResolvedValue(undefined) };
    queue = { add: jest.fn().mockResolvedValue({}) };
    service = new AccountCleanupService(
      deletions as never,
      auth as never,
      family as never,
      wallet as never,
      cars as never,
      carOwnerships as never,
      reels as never,
      statuses as never,
      chat as never,
      payments as never,
      users as never,
      alerts as never,
      queue as never,
    );
  });

  /** Every service the cleanup calls once. */
  const work = () => [
    auth.endAllAccess,
    family.handleAccountDeletion,
    cars.removeAllOwned,
    carOwnerships.removeUserLinks,
    reels.deleteAllOfUser,
    statuses.deleteAllOfUser,
    chat.removeDeletedUser,
    users.removeFromOthersLists,
    removeAvatarFile as jest.Mock,
    payments.forgetPayer,
  ];

  it('runs every step, then erases what was kept for it', async () => {
    await service.cleanUp(userId);

    for (const called of work()) expect(called).toHaveBeenCalledTimes(1);
    expect(chat.removeDeletedUser).toHaveBeenCalledWith(
      userId,
      '+966501234567',
    );
    expect(removeAvatarFile).toHaveBeenCalledWith('/uploads/avatars/a.jpg');
    // Ending a family link opens the wallet, so it is frozen after it.
    expect(wallet.setFrozen).toHaveBeenCalledWith(walletId, true, session);
    expect(users.anonymize).toHaveBeenCalledWith(userId, expect.any(Date));
    expect(deletions.finish).toHaveBeenCalledTimes(1);
  });

  it('does nothing the second time', async () => {
    await service.cleanUp(userId);
    await service.cleanUp(userId);

    for (const called of work()) expect(called).toHaveBeenCalledTimes(1);
    expect(deletions.finish).toHaveBeenCalledTimes(1);
  });

  it('goes on after a step that failed, and later repeats only that one', async () => {
    reels.deleteAllOfUser.mockRejectedValueOnce(new Error('timeout'));

    await service.cleanUp(userId);
    expect(statuses.deleteAllOfUser).toHaveBeenCalledTimes(1);
    expect(payments.forgetPayer).toHaveBeenCalledTimes(1);
    expect(deletion.lastError).toBe('reels: timeout');
    expect(deletions.finish).not.toHaveBeenCalled();

    await service.cleanUp(userId);
    expect(reels.deleteAllOfUser).toHaveBeenCalledTimes(2);
    expect(statuses.deleteAllOfUser).toHaveBeenCalledTimes(1);
    expect(deletions.finish).toHaveBeenCalledTimes(1);
  });

  it("waits for a car that a driver's open session holds", async () => {
    cars.removeAllOwned.mockResolvedValueOnce({ left: 1 });

    await service.cleanUp(userId);
    expect(deletion.lastError).toContain('cars: 1 car(s) wait');
    expect(deletions.finish).not.toHaveBeenCalled();

    await service.cleanUp(userId);
    expect(deletions.finish).toHaveBeenCalledTimes(1);
  });

  it('queues one cleanup per account, whose id is free again when it ends', async () => {
    await service.enqueue(userId);

    expect(queue.add).toHaveBeenCalledWith(
      'cleanup',
      { userId },
      {
        jobId: `cleanup-${userId}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  });

  describe('sweep', () => {
    it('queues an unfinished cleanup again, and is quiet at first', async () => {
      await service.sweep();

      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(alerts.alert).not.toHaveBeenCalled();
    });

    it('tells staff about one that is late, at most once a day', async () => {
      const now = new Date();
      deletion.deletedAt = new Date(now.getTime() - 2 * HOUR);
      deletion.lastError = 'reels: timeout';

      await service.sweep(now);
      expect(alerts.alert).toHaveBeenCalledWith(
        'ACCOUNT_CLEANUP_UNFINISHED',
        expect.any(String),
        expect.objectContaining({ userId, lastError: 'reels: timeout' }),
      );
      expect(deletions.claimAlert).toHaveBeenCalledWith(
        userId,
        now,
        new Date(now.getTime() - 24 * HOUR),
      );

      deletions.claimAlert.mockResolvedValue(false);
      await service.sweep(now);
      expect(alerts.alert).toHaveBeenCalledTimes(1);
      expect(queue.add).toHaveBeenCalledTimes(2);
    });
  });
});
