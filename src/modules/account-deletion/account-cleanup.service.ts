import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { AuthService } from '../auth/auth.service';
import { ChatService } from '../chat/chat.service';
import { CarOwnershipsService } from '../ciro-fuel/car-ownerships/car-ownerships.service';
import { CarsService } from '../ciro-fuel/cars/cars.service';
import { FamilyService } from '../family/family.service';
import { PaymentsService } from '../payments/payments.service';
import { ReelsDbRepository } from '../reels/reels-db.repository';
import { StatusRepository } from '../status/status.repository';
import { removeAvatarFile } from '../users/avatar-storage';
import { UsersRepository } from '../users/users.repository';
import { WalletService } from '../wallet/wallet.service';
import {
  ACCOUNT_CLEANUP_ALERT_REPEAT_MS,
  ACCOUNT_CLEANUP_JOB,
  ACCOUNT_CLEANUP_OVERDUE_MS,
  ACCOUNT_CLEANUP_SWEEP_LIMIT,
  ACCOUNT_DELETION_QUEUE,
} from './account-deletion.constants';
import { AccountDeletionsRepository } from './account-deletions.repository';
import { AccountDeletionDocument } from './schemas/account-deletion.schema';

type CleanupStep = [name: string, run: () => Promise<unknown>];

/**
 * Removes what a deleted account leaves behind. The account itself is already
 * closed and anonymized when this starts (AccountDeletionService.confirm).
 */
@Injectable()
export class AccountCleanupService {
  private readonly logger = new Logger(AccountCleanupService.name);

  constructor(
    private readonly deletions: AccountDeletionsRepository,
    private readonly auth: AuthService,
    private readonly family: FamilyService,
    private readonly wallet: WalletService,
    private readonly cars: CarsService,
    private readonly carOwnerships: CarOwnershipsService,
    private readonly reels: ReelsDbRepository,
    private readonly statuses: StatusRepository,
    private readonly chat: ChatService,
    private readonly payments: PaymentsService,
    private readonly users: UsersRepository,
    private readonly alerts: OpsAlertService,
    @InjectQueue(ACCOUNT_DELETION_QUEUE) private readonly queue: Queue,
  ) {}

  /** Queues the cleanup. While one is queued or running, a repeat adds none. */
  async enqueue(userId: string): Promise<void> {
    await this.queue.add(
      ACCOUNT_CLEANUP_JOB,
      { userId },
      {
        jobId: `${ACCOUNT_CLEANUP_JOB}-${userId}`,
        removeOnComplete: true,
        // The id must be free again: the sweep queues a failed cleanup anew.
        removeOnFail: true,
      },
    );
  }

  /**
   * Runs every step that is not done yet. One that fails does not hold back
   * the others: the record stays unfinished, and the sweep tries again.
   */
  async cleanUp(userId: string): Promise<void> {
    const deletion = await this.deletions.findUnfinished(userId);
    if (!deletion) return;

    const failures: string[] = [];
    for (const [name, run] of this.steps(userId, deletion)) {
      if (deletion.doneSteps.includes(name)) continue;
      try {
        await run();
        await this.deletions.markStepDone(userId, name);
      } catch (error) {
        failures.push(`${name}: ${(error as Error).message}`);
      }
    }
    if (failures.length > 0) {
      const summary = failures.join('; ');
      this.logger.warn(`Cleanup of account ${userId} not finished: ${summary}`);
      await this.deletions.saveError(userId, summary);
      return;
    }

    // Again, last: removes what a request that was still running wrote to the
    // profile after the account was closed.
    const now = new Date();
    await this.users.anonymize(userId, now);
    await this.deletions.finish(userId, now);
  }

  /** Every step can safely run again. */
  private steps(
    userId: string,
    { phoneNumber, avatarUrl }: AccountDeletionDocument,
  ): CleanupStep[] {
    return [
      // First: repeats what `confirm` did, in case the server stopped there.
      ['access', () => this.auth.endAllAccess(userId)],
      ['family', () => this.closeFamilyLink(userId)],
      ['cars', () => this.removeCars(userId)],
      ['car-links', () => this.carOwnerships.removeUserLinks(userId)],
      ['reels', () => this.reels.deleteAllOfUser(userId)],
      ['statuses', () => this.statuses.deleteAllOfUser(userId)],
      [
        'chat',
        async () => {
          if (phoneNumber) {
            await this.chat.removeDeletedUser(userId, phoneNumber);
          }
        },
      ],
      ['user-lists', () => this.users.removeFromOthersLists(userId)],
      ['avatar', () => removeAvatarFile(avatarUrl ?? '')],
      ['payments', () => this.payments.forgetPayer(userId)],
    ];
  }

  /**
   * `confirm` already ended the user's family link. This one catches a link
   * that a parent confirmed at the same moment. Unlinking opens the user's
   * own wallet, so it is frozen again.
   */
  private async closeFamilyLink(userId: string): Promise<void> {
    await this.family.handleAccountDeletion(userId);
    await this.wallet.runInTransaction(async (session) => {
      const account = await this.wallet.getOrCreateUserWallet(userId, session);
      await this.wallet.setFrozen(account._id, true, session);
    });
  }

  private async removeCars(userId: string): Promise<void> {
    const { left } = await this.cars.removeAllOwned(userId);
    if (left > 0) {
      throw new Error(`${left} car(s) wait for a driver's open fuel session`);
    }
  }

  /**
   * Queues every unfinished cleanup again: one that failed, waits for a car,
   * or was never queued because the server stopped. Tells staff about the
   * ones that take too long.
   */
  async sweep(now = new Date()): Promise<void> {
    const unfinished = await this.deletions.listUnfinished(
      ACCOUNT_CLEANUP_SWEEP_LIMIT,
    );
    for (const deletion of unfinished) {
      const userId = deletion.user.toString();
      await this.enqueue(userId);
      if (
        now.getTime() - deletion.deletedAt.getTime() >=
          ACCOUNT_CLEANUP_OVERDUE_MS &&
        (await this.deletions.claimAlert(
          userId,
          now,
          new Date(now.getTime() - ACCOUNT_CLEANUP_ALERT_REPEAT_MS),
        ))
      ) {
        await this.alerts.alert(
          'ACCOUNT_CLEANUP_UNFINISHED',
          'Data of a deleted account is not removed yet. It is tried again every 5 minutes.',
          {
            userId,
            deletedAt: deletion.deletedAt.toISOString(),
            lastError: deletion.lastError ?? null,
          },
        );
      }
    }
  }
}
