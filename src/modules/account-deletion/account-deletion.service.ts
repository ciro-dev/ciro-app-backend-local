import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser } from '../../common/types/authed-request';
import { AuthService } from '../auth/auth.service';
import type { WalletRefundRequestDocument } from '../ciro-fuel/ciro-fuel-payment/schemas/wallet-refund-request.schema';
import { WalletRefundsService } from '../ciro-fuel/ciro-fuel-payment/wallet-refunds.service';
import { CiroFuelTransactionsService } from '../ciro-fuel/ciro-fuel-transactions/ciro-fuel-transactions.service';
import { FamilyAccessService } from '../family-core/family-access.service';
import { FamilyService } from '../family/family.service';
import { PaymentsService } from '../payments/payments.service';
import { TRANSLATION_SERVICE } from '../subscriptions/subscription-services';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { UsersRepository } from '../users/users.repository';
import { WalletService } from '../wallet/wallet.service';
import { AccountCleanupService } from './account-cleanup.service';
import { DeletionBlocker } from './account-deletion.constants';
import { AccountDeletionsRepository } from './account-deletions.repository';

/** Solved by the refund itself, so they do not stop a refund request. */
const WALLET_BLOCKERS = [
  DeletionBlocker.WALLET_NOT_EMPTY,
  DeletionBlocker.REFUND_IN_PROGRESS,
];

/** Whose account it is, and what they ask from. */
type DeletionCaller = Pick<AuthUser, 'userId' | 'deviceType'>;

export interface AccountDeletionState {
  blockers: DeletionBlocker[];
  balanceHalalas: number;
  /** The newest refund request, if the user ever made one. */
  refund: WalletRefundRequestDocument | null;
  /** Translation time that is lost with the account. */
  translationSeconds: number;
}

/**
 * Deletes the caller's account: at once, with an SMS code, and only when
 * their wallet is empty. A user with money first requests a refund of all of
 * it. The user document stays, anonymized, because messages, payments and
 * the ledger point at it. AccountCleanupService removes the rest.
 */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly deletions: AccountDeletionsRepository,
    private readonly cleanup: AccountCleanupService,
    private readonly users: UsersRepository,
    private readonly auth: AuthService,
    private readonly wallet: WalletService,
    private readonly refunds: WalletRefundsService,
    private readonly payments: PaymentsService,
    private readonly fuel: CiroFuelTransactionsService,
    private readonly familyAccess: FamilyAccessService,
    private readonly family: FamilyService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  /** The account of [phoneNumber], for staff who delete it for its owner. */
  async ownerOf(phoneNumber: string): Promise<DeletionCaller> {
    const user = await this.users.findByPhoneNumber(phoneNumber);
    if (!user) throw new NotFoundException('User not found');
    return { userId: user._id.toString(), deviceType: 'phone' };
  }

  async state(caller: AuthUser): Promise<AccountDeletionState> {
    this.auth.assertPhoneCanDeleteAccount(caller);
    const { userId } = caller;
    const [blockers, balanceHalalas, refund, translation] = await Promise.all([
      this.blockers(userId),
      this.refunds.balanceHalalas(userId),
      this.refunds.latest(userId),
      this.subscriptions.getBalance(userId, TRANSLATION_SERVICE),
    ]);
    return {
      blockers,
      balanceHalalas,
      refund,
      translationSeconds: translation.balanceUnits,
    };
  }

  /**
   * Requests a refund of the whole balance. Anything else that blocks the
   * deletion must be solved first: a parent who unlinks a child after the
   * refund would get money back and need a second one.
   */
  async requestRefund(caller: AuthUser): Promise<WalletRefundRequestDocument> {
    this.auth.assertPhoneCanDeleteAccount(caller);
    const blockers = (await this.blockers(caller.userId)).filter(
      (blocker) => !WALLET_BLOCKERS.includes(blocker),
    );
    if (blockers.length > 0) throw deletionBlocked(blockers);
    return this.refunds.request(caller.userId);
  }

  cancelRefund(caller: AuthUser): Promise<WalletRefundRequestDocument> {
    this.auth.assertPhoneCanDeleteAccount(caller);
    return this.refunds.cancel(caller.userId);
  }

  async sendOtp(caller: DeletionCaller): Promise<{ message: string }> {
    this.auth.assertPhoneCanDeleteAccount(caller);
    await this.assertNotBlocked(caller.userId);
    return this.auth.sendAccountDeletionOtp(caller);
  }

  /** Checks the code and deletes the account. */
  async confirm(caller: DeletionCaller, code: string): Promise<void> {
    this.auth.assertPhoneCanDeleteAccount(caller);
    const { userId } = caller;
    await this.assertNotBlocked(userId);
    await this.auth.useAccountDeletionOtp(caller, code);

    await this.family.cancelLinkCode(userId);
    // A linked child's allowance goes back to the parent.
    await this.family.handleAccountDeletion(userId);
    await this.close(userId);

    // The account is deleted from here on, so nothing below may fail the
    // request. The sweep finds the saved record and does both again.
    try {
      await this.auth.endAllAccess(userId);
    } catch (error) {
      this.logger.error(
        `Could not sign deleted account ${userId} out: ${(error as Error).message}`,
      );
    }
    try {
      await this.cleanup.enqueue(userId);
    } catch (error) {
      this.logger.error(
        `Could not queue the cleanup of account ${userId}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * In one transaction: makes sure the wallet is still empty, freezes it so
   * no money can enter it any more, saves what the cleanup needs, and
   * anonymizes the user.
   */
  private async close(userId: string): Promise<void> {
    const now = new Date();
    await this.wallet.runInTransaction(async (session) => {
      const user = await this.users.findById(userId, session);
      if (!user) throw new NotFoundException('User not found');

      const account = await this.wallet.getOrCreateUserWallet(userId, session);
      if (account.balanceHalalas > 0) {
        throw deletionBlocked([DeletionBlocker.WALLET_NOT_EMPTY]);
      }
      if (await this.refunds.hasOpenRequest(userId, session)) {
        throw deletionBlocked([DeletionBlocker.REFUND_IN_PROGRESS]);
      }
      await this.wallet.setFrozen(account._id, true, session);
      await this.deletions.create(
        {
          userId,
          phoneNumber: user.phoneNumber,
          avatarUrl: user.avatarUrl,
          deletedAt: now,
        },
        session,
      );
      await this.users.anonymize(userId, now, session);
    });
  }

  private async assertNotBlocked(userId: string): Promise<void> {
    const blockers = await this.blockers(userId);
    if (blockers.length > 0) throw deletionBlocked(blockers);
  }

  private async blockers(userId: string): Promise<DeletionBlocker[]> {
    const [balance, refundOpen, children, paymentOpen, fuel] =
      await Promise.all([
        this.refunds.balanceHalalas(userId),
        this.refunds.hasOpenRequest(userId),
        this.familyAccess.countActiveChildren(userId),
        this.payments.hasUnsettledMoney(userId),
        this.fuel.findOpenWork(userId),
      ]);
    const checks: [DeletionBlocker, boolean][] = [
      [DeletionBlocker.WALLET_NOT_EMPTY, balance > 0],
      [DeletionBlocker.REFUND_IN_PROGRESS, refundOpen],
      [DeletionBlocker.ACCOUNT_IS_PARENT, children > 0],
      [DeletionBlocker.PAYMENT_OPEN, paymentOpen],
      [DeletionBlocker.FUEL_SESSION_ACTIVE, fuel.session],
      [DeletionBlocker.FUEL_PAYMENT_OPEN, fuel.payment],
    ];
    return checks.filter(([, blocks]) => blocks).map(([blocker]) => blocker);
  }
}

function deletionBlocked(blockers: DeletionBlocker[]): ConflictException {
  return new ConflictException({
    error: 'ACCOUNT_DELETION_BLOCKED',
    message: 'The account cannot be deleted yet',
    data: { blockers },
  });
}
