import {
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type { ClientSession, Types } from 'mongoose';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
  type PaymentHandler,
  type StoreProductMatch,
} from '../../payments/payment-handler';
import type { PaymentDocument } from '../../payments/schemas/payment.schema';
import {
  ServiceProductsService,
  type ServiceProductView,
} from '../../subscriptions/service-products.service';
import { TRANSLATION_SERVICE } from '../../subscriptions/subscription-services';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { LedgerInvariantError } from '../../wallet/ledger.errors';
import { EntryType } from '../../wallet/schemas/ledger-entry.schema';
import { WalletService } from '../../wallet/wallet.service';
import { TranslationCreditsService } from './translation-credits.service';

export const TRANSLATION_MINUTES_PURPOSE = 'translation_minutes';

/** The key of the balance entry that adds a purchase's minutes. */
function purchaseKey(payment: PaymentDocument): string {
  return `purchase:${payment._id}`;
}

/** The key of the entry that takes back a refunded purchase's minutes. */
function refundKeyOf(payment: PaymentDocument, refundKey: string): string {
  return `refund:${payment._id}:${refundKey}`;
}

/**
 * Adds the minutes of a paid package (Task 10), and takes them back when
 * the payment is refunded (Payment task 7). It has no default provider:
 * nothing is sold until PAYMENT_PROVIDER_TRANSLATION_MINUTES names one. On
 * iPhone, PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS=apple sells the package's
 * Apple product.
 */
@Injectable()
export class TranslationMinutesHandler implements PaymentHandler, OnModuleInit {
  readonly purpose = TRANSLATION_MINUTES_PURPOSE;
  readonly description = 'Ciro translation minutes';

  constructor(
    private readonly registry: PaymentHandlerRegistry,
    private readonly products: ServiceProductsService,
    private readonly subscriptions: SubscriptionsService,
    private readonly wallet: WalletService,
    private readonly credits: TranslationCreditsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async canStart(_userId: string, referenceId?: string): Promise<void> {
    const product = await this.packageOf(referenceId);
    if (!product?.active)
      throw new NotFoundException('There is no such package');
  }

  /**
   * Runs in the payment's transaction, so the minutes, the sale in the ledger
   * and the completed payment are saved together, or not at all.
   */
  async onPaid(
    payment: PaymentDocument,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void> {
    // Also a package that was turned off since: it was paid for.
    const product = await this.packageOf(payment.referenceId);
    if (!product) {
      throw new PaymentHandlerRefusal(
        'PACKAGE_NOT_FOUND',
        `There is no translation package ${payment.referenceId ?? ''}`,
      );
    }
    await this.subscriptions.grant(
      {
        userId: payment.user,
        service: TRANSLATION_SERVICE,
        units: product.units,
        reason: 'purchase',
        idempotencyKey: purchaseKey(payment),
        paymentId: payment._id,
      },
      session,
    );
    try {
      await this.wallet.transfer(
        {
          type: EntryType.PURCHASE,
          fromAccountId: fundsAccountId,
          toAccountId: await this.wallet.getSystemAccount(
            'translation_revenue',
          ),
          amountHalalas: payment.amountHalalas,
          idempotencyKey: `translation-minutes:${payment._id}`,
          initiator: { kind: 'system' },
        },
        session,
      );
    } catch (error) {
      // Retrying cannot help with this: a person reviews the payment.
      if (error instanceof LedgerInvariantError) {
        throw new PaymentHandlerRefusal('LEDGER_INVARIANT', error.message);
      }
      throw error;
    }
  }

  /**
   * A refund in full takes back the package's minutes, down to 0 and never
   * below, and moves the sale back to the account the money came from. A
   * part of a package cannot be refunded, as minutes are not priced one by
   * one.
   */
  async onRefunded(
    payment: PaymentDocument,
    amountHalalas: number,
    refundKey: string,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void> {
    if (amountHalalas !== payment.amountHalalas) {
      throw new ConflictException(
        'A translation package is refunded in full only',
      );
    }
    const key = refundKeyOf(payment, refundKey);
    await this.subscriptions.takeBack(
      {
        userId: payment.user,
        service: TRANSLATION_SERVICE,
        grantKey: purchaseKey(payment),
        idempotencyKey: key,
      },
      session,
    );
    await this.wallet.transfer(
      {
        type: EntryType.PURCHASE_REVERSAL,
        fromAccountId: await this.wallet.getSystemAccount(
          'translation_revenue',
        ),
        toAccountId: fundsAccountId,
        amountHalalas,
        idempotencyKey: `translation-${key}`,
        initiator: { kind: 'system' },
      },
      session,
    );
  }

  /**
   * The refund was reversed: what it took comes back, and so does the sale.
   */
  async onRefundReversed(
    payment: PaymentDocument,
    refundKey: string,
    session: ClientSession,
    fundsAccountId: Types.ObjectId,
  ): Promise<void> {
    const refund = payment.refunds.find(
      (entry) => entry.providerReference === refundKey,
    );
    const key = refundKeyOf(payment, refundKey);
    await this.subscriptions.giveBack(
      {
        userId: payment.user,
        service: TRANSLATION_SERVICE,
        takeBackKey: key,
        idempotencyKey: `${key}:reversed`,
      },
      session,
    );
    await this.wallet.transfer(
      {
        type: EntryType.PURCHASE,
        fromAccountId: fundsAccountId,
        toAccountId: await this.wallet.getSystemAccount('translation_revenue'),
        amountHalalas: refund?.amountHalalas ?? payment.amountHalalas,
        idempotencyKey: `translation-${key}:reversed`,
        initiator: { kind: 'system' },
      },
      session,
    );
  }

  /**
   * The package an Apple product sells, also one turned off since: the
   * transaction is paid. Its price is the package's, as the ledger counts
   * it.
   */
  async productForStore(
    store: string,
    storeProductId: string,
  ): Promise<StoreProductMatch | null> {
    if (store !== 'apple') return null;
    const product = await this.products.findByAppleProductId(
      storeProductId,
      TRANSLATION_SERVICE,
    );
    return product
      ? { referenceId: product.id, amountHalalas: product.priceHalalas }
      : null;
  }

  /** What is left, without the seconds a running call has used. */
  async appFields(userId: string): Promise<{ remainingSeconds: number }> {
    return { remainingSeconds: await this.credits.remainingSeconds(userId) };
  }

  private packageOf(id?: string): Promise<ServiceProductView | null> {
    return id
      ? this.products.findForService(id, TRANSLATION_SERVICE)
      : Promise.resolve(null);
  }
}
