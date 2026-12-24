import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SystemAccountCode } from '../wallet/schemas/ledger-account.schema';
import {
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import {
  PAYMENT_PLATFORMS,
  PaymentDocument,
  PaymentPlatform,
} from './schemas/payment.schema';

/** What a service asks the payments module to start. */
export interface StartPaymentInput {
  userId: string;
  /** The purpose of a registered handler, such as 'wallet_top_up'. */
  purpose: string;
  /** What is bought, such as a product ID. Empty for a wallet top-up. */
  referenceId?: string;
  amountHalalas: number;
  idempotencyKey: string;
  /** The app's platform, for a provider set per platform. */
  platform?: PaymentPlatform;
  /** For a provider that needs an email. Defaults to the user's own. */
  email?: string;
  /** The payer's IP address, for a provider that asks for it. */
  payerIp?: string;
  /**
   * The store product that sells it, for a store provider such as Apple:
   * the app buys this product in the store's own payment sheet.
   */
  storeProductId?: string;
}

/** What the payments module gives a provider to prepare. */
export interface PreparePaymentInput extends StartPaymentInput {
  /** Shown on the provider's page: the handler's description. */
  description: string;
}

/** What `prepare` returns: what `start` needs, and what the payment keeps. */
export interface PreparedPayment<TData> {
  data: TData;
  /** Saved on the payment, for a provider that signs callbacks with it. */
  payerEmail?: string;
  /**
   * Saved on the payment, for a store purchase: the product the app buys,
   * and the user's account token, which the store's transaction carries.
   */
  store?: { productId: string; accountToken: string };
}

/**
 * What a provider's status request found about a payment:
 * - paid: the money arrived. Its amount and currency are checked first.
 * - failed: the provider declined the payment.
 * - pending: the provider knows the payment, but it has no result yet.
 * - not_found: the provider does not know the payment.
 * - unknown: no answer could be read. Nothing changes.
 */
export type PaymentStatusCheck =
  | {
      outcome: 'paid';
      providerStatus: string;
      providerTransactionId: string;
      /** Null when the provider's amount could not be read. */
      amountHalalas: number | null;
      currency: string;
    }
  | { outcome: 'failed'; providerStatus: string; providerTransactionId: string }
  | {
      outcome: 'pending';
      providerStatus: string;
      providerTransactionId: string;
    }
  | { outcome: 'not_found' }
  | { outcome: 'unknown'; reason: string };

/**
 * What a provider reports after starting a payment:
 * - redirect: the user pays on the provider's page.
 * - paid: the money is there; the payment is settled at once.
 * - rejected: the provider refused; no money can arrive.
 * - unknown: no clear answer; a webhook may still bring the money.
 * - store: the user pays in the store's own sheet, such as Apple's, and the
 *   app reports the store's transaction.
 * `reason` is saved on the payment; `message` is the API's answer.
 */
export type PaymentStartOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'store' }
  | { kind: 'paid'; providerStatus: string; providerTransactionId: string }
  | { kind: 'rejected'; reason: string; message: string }
  | { kind: 'unknown'; reason: string; message: string };

/**
 * A payment provider, such as EdfaPay. `prepare` runs before the payment
 * record exists and throws to refuse the payment. Its `data` is given to
 * `start`.
 */
export interface PaymentProvider<TPrepared = unknown> {
  readonly name: string;
  /**
   * The ledger account this provider's money arrives in. A handler posts a
   * paid payment from it, and a refund back to it.
   */
  readonly ledgerAccount: SystemAccountCode;
  /**
   * The platforms this provider serves, such as `ios` for Apple. Startup
   * refuses a setting that names it for another platform, or for all of
   * them. Absent: every platform.
   */
  readonly platforms?: readonly PaymentPlatform[];
  /**
   * The app store this provider sells through, such as 'apple'. A purpose
   * sold through it needs the handler's `productForStore`.
   */
  readonly store?: string;
  /**
   * A payment with no word of money fails after the usual time with no
   * alert: the user usually just cancelled in the store's sheet. A paid one
   * whose credit fails still alerts.
   */
  readonly expiresQuietly?: boolean;
  /** The ledger account of one payment, when it depends on the payment. */
  ledgerAccountFor?(payment: PaymentDocument): SystemAccountCode;
  /** Throws at startup when a purpose selects the provider but it is not set up. */
  assertReady?(): void;
  prepare(input: PreparePaymentInput): Promise<PreparedPayment<TPrepared>>;
  start(
    payment: PaymentDocument,
    prepared: TPrepared,
  ): Promise<PaymentStartOutcome>;
  /**
   * Asks the provider about a payment that has no result yet. The recovery
   * job calls it. A provider without one is not asked.
   */
  checkStatus?(payment: PaymentDocument): Promise<PaymentStatusCheck>;
}

/** Injection token: every payment provider this server has. */
export const PAYMENT_PROVIDERS = Symbol('PAYMENT_PROVIDERS');

/** The setting that names the provider for a purpose and platform. */
export function providerSettingName(
  purpose: string,
  platform?: PaymentPlatform,
): string {
  const setting = `PAYMENT_PROVIDER_${purpose.toUpperCase()}`;
  return platform ? `${setting}_${platform.toUpperCase()}` : setting;
}

/**
 * Picks the provider for a new payment. The first set of these wins:
 * PAYMENT_PROVIDER_<PURPOSE>_<PLATFORM>, PAYMENT_PROVIDER_<PURPOSE>, and the
 * handler's default provider.
 */
@Injectable()
export class PaymentProviderSelector implements OnApplicationBootstrap {
  private readonly providers: ReadonlyMap<string, PaymentProvider>;

  constructor(
    @Inject(PAYMENT_PROVIDERS) providers: PaymentProvider[],
    private readonly handlers: PaymentHandlerRegistry,
    private readonly config: ConfigService,
  ) {
    this.providers = new Map(providers.map((p) => [p.name, p]));
  }

  /**
   * Refuses to start the server when a purpose, on any platform, names an
   * unknown provider, names `mock` in production, names a provider for a
   * platform it does not serve, or names a store provider its handler
   * cannot sell through. A provider that is selected must also be set up.
   * Handlers register in `onModuleInit`, which runs before this.
   */
  onApplicationBootstrap(): void {
    const production = this.config.get<string>('NODE_ENV') === 'production';
    const selected = new Set<PaymentProvider>();
    for (const purpose of this.handlers.purposes()) {
      for (const platform of [undefined, ...PAYMENT_PLATFORMS]) {
        const choice = this.choose(purpose, platform);
        if (!choice) continue;
        const provider = this.providers.get(choice.name);
        if (!provider) {
          throw new Error(
            `${choice.source} names an unknown payment provider "${choice.name}"`,
          );
        }
        if (production && choice.name === 'mock') {
          throw new Error(
            `${choice.source} names the mock payment provider, which is refused in production`,
          );
        }
        if (
          provider.platforms &&
          (!platform || !provider.platforms.includes(platform))
        ) {
          const settings = provider.platforms
            .map((served) => providerSettingName(purpose, served))
            .join(' or ');
          throw new Error(
            `${choice.source} names the ${provider.name} payment provider, which serves only ${provider.platforms.join(', ')}: name it in ${settings} instead`,
          );
        }
        if (provider.store && !this.handlers.get(purpose)?.productForStore) {
          throw new Error(
            `${choice.source} names the ${provider.name} payment provider, but the "${purpose}" handler cannot sell through it: it has no productForStore`,
          );
        }
        selected.add(provider);
      }
    }
    for (const provider of selected) provider.assertReady?.();
  }

  /** The provider of an existing payment, by the name saved on it. */
  byName(name: string): PaymentProvider | undefined {
    return this.providers.get(name);
  }

  /**
   * The ledger account a payment's money arrived in: its provider's. Throws
   * when this server has no provider by the name saved on the payment.
   */
  ledgerAccountOf(payment: PaymentDocument): SystemAccountCode {
    const provider = this.providers.get(payment.provider);
    if (!provider) {
      throw new PaymentHandlerRefusal(
        'UNKNOWN_PROVIDER',
        `This server has no payment provider "${payment.provider}"`,
      );
    }
    return provider.ledgerAccountFor?.(payment) ?? provider.ledgerAccount;
  }

  /** Providers whose payments with no word of money fail with no alert. */
  quietProviderNames(): string[] {
    return [...this.providers.values()]
      .filter((provider) => provider.expiresQuietly)
      .map((provider) => provider.name);
  }

  /** The purposes that some platform sells through the provider `name`. */
  purposesSoldThrough(name: string): string[] {
    return this.handlers
      .purposes()
      .filter((purpose) =>
        [undefined, ...PAYMENT_PLATFORMS].some(
          (platform) => this.choose(purpose, platform)?.name === name,
        ),
      );
  }

  /** 503 when no provider is set for this purpose. */
  select(purpose: string, platform?: PaymentPlatform): PaymentProvider {
    const choice = this.choose(purpose, platform);
    const provider = choice && this.providers.get(choice.name);
    if (!provider) {
      throw new ServiceUnavailableException(
        'No payment provider is configured for this payment',
      );
    }
    return provider;
  }

  private choose(
    purpose: string,
    platform?: PaymentPlatform,
  ): { name: string; source: string } | undefined {
    const settings = platform
      ? [providerSettingName(purpose, platform), providerSettingName(purpose)]
      : [providerSettingName(purpose)];
    for (const setting of settings) {
      const name = this.config.get<string>(setting)?.trim().toLowerCase();
      if (name) return { name, source: setting };
    }
    const name = this.handlers.get(purpose)?.defaultProvider;
    return name
      ? { name, source: `The default provider of "${purpose}"` }
      : undefined;
  }
}
