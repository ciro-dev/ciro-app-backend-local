import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentHandlerRegistry } from './payment-handler';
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
}

/**
 * What a provider reports after starting a payment:
 * - redirect: the user pays on the provider's page.
 * - paid: the money is there; the payment is settled at once.
 * - rejected: the provider refused; no money can arrive.
 * - unknown: no clear answer; a webhook may still bring the money.
 * `reason` is saved on the payment; `message` is the API's answer.
 */
export type PaymentStartOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'paid'; providerStatus: string; providerTransactionId: string }
  | { kind: 'rejected'; reason: string; message: string }
  | { kind: 'unknown'; reason: string; message: string };

/**
 * A payment provider, such as EdfaPay. `prepare` runs before the payment
 * record exists and throws to refuse the payment. What it returns is given
 * to `start`.
 */
export interface PaymentProvider<TPrepared = unknown> {
  readonly name: string;
  prepare(input: StartPaymentInput): Promise<TPrepared>;
  start(
    payment: PaymentDocument,
    prepared: TPrepared,
  ): Promise<PaymentStartOutcome>;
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
   * unknown provider, or names `mock` in production. Handlers register in
   * `onModuleInit`, which runs before this.
   */
  onApplicationBootstrap(): void {
    const production = this.config.get<string>('NODE_ENV') === 'production';
    for (const purpose of this.handlers.purposes()) {
      for (const platform of [undefined, ...PAYMENT_PLATFORMS]) {
        const choice = this.choose(purpose, platform);
        if (!choice) continue;
        if (!this.providers.has(choice.name)) {
          throw new Error(
            `${choice.source} names an unknown payment provider "${choice.name}"`,
          );
        }
        if (production && choice.name === 'mock') {
          throw new Error(
            `${choice.source} names the mock payment provider, which is refused in production`,
          );
        }
      }
    }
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
