import {
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type { ClientSession, Types } from 'mongoose';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
  type PaymentHandler,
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

export const TRANSLATION_MINUTES_PURPOSE = 'translation_minutes';

/**
 * Adds the minutes of a paid package (Task 10). It has no default provider:
 * nothing is sold until PAYMENT_PROVIDER_TRANSLATION_MINUTES names one.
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
        idempotencyKey: `purchase:${payment._id}`,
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

  private packageOf(id?: string): Promise<ServiceProductView | null> {
    return id
      ? this.products.findForService(id, TRANSLATION_SERVICE)
      : Promise.resolve(null);
  }
}
