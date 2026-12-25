import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { UsersRepository } from '../../users/users.repository';
import { isOpenPaymentStatus } from '../enums/payment-status.enum';
import {
  PaymentHandlerRegistry,
  type StoreProductMatch,
} from '../payment-handler';
import {
  PaymentChangedMeanwhileError,
  PaymentRefundsService,
} from '../payment-refunds.service';
import {
  PaymentsRepository,
  type StoreTransaction,
} from '../payments.repository';
import {
  appStatusOf,
  paymentAlertDetails,
  PaymentsService,
  type AppPaymentStatus,
} from '../payments.service';
import type { PaymentDocument } from '../schemas/payment.schema';
import { StoreAccountTokensRepository } from '../store-account-tokens.repository';
import { APPLE_CONFIG, type AppleConfig } from './apple.config';
import { APPLE_PROVIDER } from './apple.provider';
import {
  APPLE_VERIFIER,
  type AppleTransaction,
  type AppleVerifier,
} from './apple-verifier';

/** The app's answer (contract: POST /payments/apple/transactions). */
export interface AppleTransactionAnswer {
  paymentId: string;
  status: AppPaymentStatus;
  /** More fields from the purpose's handler, such as `remainingSeconds`. */
  [field: string]: unknown;
}

/** Who reported the transaction: the signed-in app, or Apple itself. */
type Reporter =
  | { kind: 'app'; userId: string; paymentId?: string }
  | { kind: 'notification' };

/** Apple's notifications that change a payment. Others are only logged. */
const HANDLED_NOTIFICATIONS = ['ONE_TIME_CHARGE', 'REFUND', 'REFUND_REVERSED'];

/** All of a transaction, in Apple's thousandths of a percent. */
const FULL_REVOCATION = 100_000;

/** Open payments tried before the transaction gets a payment of its own. */
const ATTACH_TRIES = 3;

/** A retry cannot change these answers. A payment that changed meanwhile can. */
function isFinal(error: unknown): boolean {
  return (
    error instanceof HttpException &&
    error.getStatus() < 500 &&
    !(error instanceof PaymentChangedMeanwhileError)
  );
}

function isPartialRefund(transaction: AppleTransaction): boolean {
  return (
    transaction.revocationType === 'REFUND_PRORATED' ||
    (transaction.revocationPercentage !== undefined &&
      transaction.revocationPercentage < FULL_REVOCATION)
  );
}

function storeTransaction(transaction: AppleTransaction): StoreTransaction {
  return {
    transactionId: transaction.transactionId,
    environment: transaction.environment,
    priceMilli: transaction.price,
    currency: transaction.currency,
    providerStatus: 'purchased',
    at: new Date(),
  };
}

function transactionDetails(
  transaction: AppleTransaction,
): Record<string, unknown> {
  return {
    transactionId: transaction.transactionId,
    productId: transaction.productId,
    environment: transaction.environment,
    type: transaction.type,
    quantity: transaction.quantity,
  };
}

/**
 * Apple in-app purchases (Payment task 7). A transaction adds what it paid
 * for once, whether the app reports it, a retry repeats it, or Apple's
 * notification brings it. Apple's transaction ID is the key: a unique index
 * on the payments lets one payment carry it.
 */
@Injectable()
export class AppleTransactionsService {
  private readonly logger = new Logger(AppleTransactionsService.name);

  constructor(
    @Inject(APPLE_VERIFIER) private readonly verifier: AppleVerifier,
    @Inject(APPLE_CONFIG) private readonly config: AppleConfig,
    private readonly tokens: StoreAccountTokensRepository,
    private readonly repository: PaymentsRepository,
    private readonly payments: PaymentsService,
    private readonly refunds: PaymentRefundsService,
    private readonly handlers: PaymentHandlerRegistry,
    private readonly alerts: OpsAlertService,
    private readonly users: UsersRepository,
  ) {}

  /**
   * A transaction the app reports after Apple's payment sheet, or on the
   * next launch when the app closed during payment. The same transaction
   * gets the same answer.
   */
  async submit(
    userId: string,
    signedTransaction: string,
    paymentId?: string,
  ): Promise<AppleTransactionAnswer> {
    const transaction =
      await this.verifier.verifyTransaction(signedTransaction);
    const payment = await this.credit(transaction, {
      kind: 'app',
      userId,
      paymentId,
    });
    const extra = await this.handlers.get(payment.purpose)?.appFields?.(userId);
    return {
      ...extra,
      paymentId: payment._id,
      status: appStatusOf(payment.status),
    };
  }

  /**
   * A notification from Apple. What a retry cannot fix is answered with
   * success, so Apple stops sending it. Anything else throws, and Apple
   * sends the notification again later.
   */
  async notify(signedPayload: string): Promise<void> {
    const notification = await this.verifier.verifyNotification(signedPayload);
    const { notificationType: type, notificationUUID: id } = notification;
    if (!HANDLED_NOTIFICATIONS.includes(type)) {
      this.logger.log(
        `Apple notification ${type} (${id ?? 'no id'}) changes nothing`,
      );
      return;
    }
    if (!notification.signedTransactionInfo) {
      this.logger.warn(
        `Apple notification ${type} (${id ?? 'no id'}) has no transaction`,
      );
      return;
    }
    const transaction = await this.verifier.verifyTransaction(
      notification.signedTransactionInfo,
    );

    try {
      if (transaction.environment !== notification.environment) {
        throw new UnprocessableEntityException(
          'The notification and its transaction name different environments',
        );
      }
      if (type === 'ONE_TIME_CHARGE') {
        await this.credit(transaction, { kind: 'notification' });
      } else if (type === 'REFUND') {
        await this.refund(transaction);
      } else {
        await this.reverseRefund(transaction);
      }
    } catch (error) {
      if (!isFinal(error)) throw error;
      this.logger.warn(
        `Apple notification ${type} for transaction ${transaction.transactionId} changed nothing: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Checks the transaction, then saves it on a payment and credits it. A
   * transaction already saved is credited again only if its payment is
   * still open.
   */
  private async credit(
    transaction: AppleTransaction,
    reporter: Reporter,
  ): Promise<PaymentDocument> {
    const owner = await this.ownerOf(transaction, reporter);
    await this.assertEnvironment(transaction, owner);
    await this.assertOneConsumable(transaction);

    const known = await this.repository.findByProviderTransaction(
      APPLE_PROVIDER,
      transaction.transactionId,
    );
    if (known) return this.settleIfOpen(known);
    if (transaction.revocationDate !== undefined) {
      throw new ConflictException(
        'Apple refunded this purchase, so it adds nothing',
      );
    }

    const fields = storeTransaction(transaction);
    const payment =
      (await this.attach(
        transaction,
        owner,
        fields,
        reporter.kind === 'app' ? reporter.paymentId : undefined,
      )) ?? (await this.createFor(transaction, owner, fields));
    return this.settleIfOpen(payment);
  }

  /** The user the transaction's account token names. */
  private async ownerOf(
    transaction: AppleTransaction,
    reporter: Reporter,
  ): Promise<string> {
    const token = transaction.appAccountToken;
    const owner = token ? await this.tokens.userIdFor(token) : null;
    if (!owner) {
      await this.report(
        'APPLE_TRANSACTION_UNMATCHED',
        token
          ? 'An Apple transaction names an account token that no user has'
          : 'An Apple transaction has no account token',
        transaction,
      );
      throw new UnprocessableEntityException(
        'This purchase does not name a Ciro account',
      );
    }
    if (reporter.kind === 'app' && owner !== reporter.userId.toLowerCase()) {
      throw new ForbiddenException('This purchase belongs to another account');
    }
    return owner;
  }

  /**
   * A production server takes real money, and sandbox money only from the
   * test accounts, such as App Review's. Other servers take sandbox money
   * only.
   */
  private async assertEnvironment(
    transaction: AppleTransaction,
    owner: string,
  ): Promise<void> {
    if (!this.config.production) {
      if (transaction.environment === 'Sandbox') return;
      throw new ForbiddenException(
        'This server accepts only Sandbox purchases',
      );
    }
    if (
      transaction.environment === 'Production' ||
      this.config.sandboxUserIds.has(owner) ||
      (await this.isReviewer(owner))
    ) {
      return;
    }
    throw new ForbiddenException(
      'Sandbox purchases are accepted only from test accounts',
    );
  }

  private async isReviewer(userId: string): Promise<boolean> {
    const { reviewPhoneNumber } = this.config;
    if (!reviewPhoneNumber) return false;
    const user = await this.users.findById(userId);
    return user?.phoneNumber === reviewPhoneNumber;
  }

  /** Each package is one consumable product, bought once at a time. */
  private async assertOneConsumable(
    transaction: AppleTransaction,
  ): Promise<void> {
    if (transaction.type === 'Consumable' && transaction.quantity === 1) return;
    await this.report(
      'APPLE_TRANSACTION_UNSUPPORTED',
      `An Apple transaction is ${transaction.quantity ?? 'an unknown number'} of "${transaction.type ?? 'unknown type'}"; only one consumable is sold at a time`,
      transaction,
    );
    throw new UnprocessableEntityException(
      'Only one consumable product is sold at a time',
    );
  }

  /**
   * Saves the transaction on the user's open payment for the product: the
   * one the app named, otherwise the oldest. Null when there is none.
   */
  private async attach(
    transaction: AppleTransaction,
    owner: string,
    fields: StoreTransaction,
    paymentId?: string,
  ): Promise<PaymentDocument | null> {
    for (let attempt = 1; attempt <= ATTACH_TRIES; attempt++) {
      const named =
        attempt === 1 && paymentId
          ? await this.repository.findOpenStorePayment(
              owner,
              APPLE_PROVIDER,
              transaction.productId,
              paymentId,
            )
          : null;
      const open =
        named ??
        (await this.repository.findOpenStorePayment(
          owner,
          APPLE_PROVIDER,
          transaction.productId,
        ));
      if (!open) return null;
      try {
        const attached = await this.repository.attachStoreTransaction(
          open._id,
          APPLE_PROVIDER,
          fields,
        );
        // Null: the payment expired or got another transaction first.
        if (attached) return attached;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        // Another request saved this transaction first: use its payment.
        const saved = await this.repository.findByProviderTransaction(
          APPLE_PROVIDER,
          transaction.transactionId,
        );
        if (saved) return saved;
        throw error;
      }
    }
    return null;
  }

  /**
   * A transaction with no open payment, such as when the app closed during
   * payment, or Ask to Buy was approved after the payment expired. The
   * package and its price come from the purpose that sells the product.
   */
  private async createFor(
    transaction: AppleTransaction,
    owner: string,
    fields: StoreTransaction,
  ): Promise<PaymentDocument> {
    const match = await this.productFor(transaction.productId);
    if (!match) {
      await this.report(
        'APPLE_PRODUCT_UNKNOWN',
        `No package sells the Apple product ${transaction.productId}`,
        transaction,
      );
      throw new UnprocessableEntityException(
        'No package sells this Apple product',
      );
    }
    return this.repository.createStorePurchase({
      id: randomUUID(),
      userId: owner,
      purpose: match.purpose,
      referenceId: match.referenceId,
      amountHalalas: match.amountHalalas,
      provider: APPLE_PROVIDER,
      platform: 'ios',
      idempotencyKey: `apple:${transaction.transactionId}`,
      orderId: randomUUID(),
      storeProductId: transaction.productId,
      storeAccountToken: transaction.appAccountToken ?? '',
      transaction: fields,
    });
  }

  /**
   * Every purpose that can sell a store product is asked, whatever the
   * provider settings say now: the transaction is paid, also after Apple was
   * turned off for new purchases.
   */
  private async productFor(
    productId: string,
  ): Promise<(StoreProductMatch & { purpose: string }) | null> {
    for (const purpose of this.handlers.purposes()) {
      const handler = this.handlers.get(purpose);
      const match = await handler?.productForStore?.(APPLE_PROVIDER, productId);
      if (match) return { ...match, purpose };
    }
    return null;
  }

  private settleIfOpen(payment: PaymentDocument): Promise<PaymentDocument> {
    return isOpenPaymentStatus(payment.status) && payment.paidAt
      ? this.payments.retrySettlement(payment)
      : Promise.resolve(payment);
  }

  /**
   * Apple refunded the transaction: all of it is taken back. A refund of a
   * purchase that is not saved yet fails, so Apple sends it again: the
   * purchase may still arrive, and would then add minutes that were paid
   * back.
   */
  private async refund(transaction: AppleTransaction): Promise<void> {
    const payment = await this.paymentOf(transaction, 'refunded');
    if (!payment) {
      throw new ServiceUnavailableException(
        'No payment carries this transaction yet; send the refund again later',
      );
    }
    if (transaction.revocationDate === undefined) {
      this.logger.warn(
        `Apple reported a refund of transaction ${transaction.transactionId} with no refund date`,
      );
      return;
    }
    if (isPartialRefund(transaction)) {
      await this.alerts.alert(
        'APPLE_PARTIAL_REFUND',
        'Apple refunded part of a purchase. Only full refunds are taken back on their own, so a person decides.',
        paymentAlertDetails(payment, {
          transactionId: transaction.transactionId,
          revocationType: transaction.revocationType,
          revocationPercentage: transaction.revocationPercentage,
        }),
      );
      return;
    }
    try {
      await this.refunds.record(payment._id, {
        amountHalalas: payment.amountHalalas,
        providerReference: `apple-refund:${transaction.transactionId}:${transaction.revocationDate}`,
        reason: 'Refunded by Apple',
      });
    } catch (error) {
      if (!isFinal(error)) throw error;
      await this.alerts.alert(
        'APPLE_REFUND_NOT_RECORDED',
        `Apple refunded a purchase, but the refund could not be recorded: ${(error as Error).message}`,
        paymentAlertDetails(payment, {
          transactionId: transaction.transactionId,
        }),
      );
    }
  }

  /** Apple reversed its refund: what the refund took comes back. */
  private async reverseRefund(transaction: AppleTransaction): Promise<void> {
    const payment = await this.paymentOf(transaction, 'refund reversed');
    if (!payment) return;
    let reversed: PaymentDocument | null;
    try {
      reversed = await this.refunds.reverseLatest(payment._id, new Date());
    } catch (error) {
      if (!isFinal(error)) throw error;
      await this.alerts.alert(
        'APPLE_REFUND_REVERSAL_NOT_RECORDED',
        `Apple reversed a refund, but the reversal could not be recorded: ${(error as Error).message}`,
        paymentAlertDetails(payment, {
          transactionId: transaction.transactionId,
        }),
      );
      return;
    }
    if (!reversed) {
      this.logger.log(
        `Apple reversed a refund of transaction ${transaction.transactionId}, but no refund is in force`,
      );
    }
  }

  /** The payment that carries the transaction, or null with an alert. */
  private async paymentOf(
    transaction: AppleTransaction,
    event: string,
  ): Promise<PaymentDocument | null> {
    const payment = await this.repository.findByProviderTransaction(
      APPLE_PROVIDER,
      transaction.transactionId,
    );
    if (!payment) {
      await this.report(
        'APPLE_REFUND_UNMATCHED',
        `Apple reported a transaction as ${event}, but no payment carries it`,
        transaction,
      );
    }
    return payment;
  }

  /**
   * An alert on a production server. Elsewhere a warning: a staging server
   * gets Apple's sandbox notifications for purchases made on production,
   * such as App Review's.
   */
  private async report(
    code: string,
    message: string,
    transaction: AppleTransaction,
  ): Promise<void> {
    if (this.config.production) {
      await this.alerts.alert(code, message, transactionDetails(transaction));
    } else {
      this.logger.warn(`${code}: ${message} (${transaction.transactionId})`);
    }
  }
}
