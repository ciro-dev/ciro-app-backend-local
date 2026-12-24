import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentStatus } from '../../payments/enums/payment-status.enum';
import { providerSettingName } from '../../payments/payment-provider';
import {
  PaymentsService,
  type PaymentNextStep,
} from '../../payments/payments.service';
import type { PaymentPlatform } from '../../payments/schemas/payment.schema';
import {
  ServiceProductsService,
  type ServiceProductView,
} from '../../subscriptions/service-products.service';
import { TRANSLATION_SERVICE } from '../../subscriptions/subscription-services';
import type { PurchaseMinutesDto } from '../dto/purchase-minutes.dto';
import { TranslationCreditsService } from './translation-credits.service';
import { TRANSLATION_MINUTES_PURPOSE } from './translation-minutes.handler';

/** A package as the app shows it (contract, "Buying minutes"). */
export interface MinutesPackage {
  packageId: string;
  name: string;
  minutes: number;
  priceHalalas: number;
  appleProductId: string | null;
}

export interface MinutesPurchase {
  paymentId: string;
  status: 'pending' | 'completed' | 'failed';
  next: PaymentNextStep;
  remainingSeconds: number;
}

/** Sells translation minutes through the payments module (Task 10). */
@Injectable()
export class TranslationPackagesService {
  constructor(
    private readonly products: ServiceProductsService,
    private readonly payments: PaymentsService,
    private readonly credits: TranslationCreditsService,
    private readonly config: ConfigService,
  ) {}

  /** Empty while the user could not pay, so the app offers nothing. */
  async list(platform?: PaymentPlatform): Promise<MinutesPackage[]> {
    if (!this.canPay(platform)) return [];
    const products = await this.products.listActive(TRANSLATION_SERVICE);
    return products
      .filter((product) => isSoldOn(product, platform))
      .map(({ id, name, units, priceHalalas, appleProductId }) => ({
        packageId: id,
        name,
        minutes: Math.floor(units / 60),
        priceHalalas,
        appleProductId,
      }));
  }

  /** The minutes and the price come from the package, never from the app. */
  async purchase(
    userId: string,
    { packageId, shownPriceHalalas, platform }: PurchaseMinutesDto,
    idempotencyKey: string,
    payerIp?: string,
  ): Promise<MinutesPurchase> {
    const product = await this.products.findForService(
      packageId,
      TRANSLATION_SERVICE,
    );
    if (!product) throw new NotFoundException('There is no such package');
    // Apple shows and charges its own price, so there is nothing to compare.
    const hasNewPrice =
      platform !== 'ios' && product.priceHalalas !== shownPriceHalalas;
    // The app then loads the packages again, and shows that one is gone.
    if (hasNewPrice || !product.active || !isSoldOn(product, platform)) {
      throw new ConflictException({
        message: 'The price or the package changed. Load the packages again.',
        error: 'price_changed',
      });
    }

    const { paymentId, status, next } = await this.payments.start({
      userId,
      purpose: TRANSLATION_MINUTES_PURPOSE,
      referenceId: product.id,
      amountHalalas: product.priceHalalas,
      idempotencyKey,
      platform,
      payerIp,
    });
    return {
      paymentId,
      status: appStatus(status),
      next,
      remainingSeconds: await this.credits.remainingSeconds(userId),
    };
  }

  /**
   * A mock in production would give anyone free minutes. The payments module
   * refuses to start with one there, so this is a second guard.
   */
  private canPay(platform?: PaymentPlatform): boolean {
    const provider = [
      ...(platform
        ? [providerSettingName(TRANSLATION_MINUTES_PURPOSE, platform)]
        : []),
      providerSettingName(TRANSLATION_MINUTES_PURPOSE),
    ]
      .map((setting) => this.config.get<string>(setting)?.trim().toLowerCase())
      .find(Boolean);
    if (!provider) return false;
    return provider !== 'mock' || this.config.get('NODE_ENV') !== 'production';
  }
}

/** Monthly plans exist in the data only. An iPhone sells what Apple sells. */
function isSoldOn(
  product: ServiceProductView,
  platform?: PaymentPlatform,
): boolean {
  if (product.type !== 'pack') return false;
  return platform !== 'ios' || product.appleProductId !== null;
}

/** A payment in review may still be credited, so the app keeps waiting. */
function appStatus(status: PaymentStatus): MinutesPurchase['status'] {
  switch (status) {
    case PaymentStatus.COMPLETED:
      return 'completed';
    case PaymentStatus.FAILED:
    case PaymentStatus.REFUNDED:
      return 'failed';
    default:
      return 'pending';
  }
}
