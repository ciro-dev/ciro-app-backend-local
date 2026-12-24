import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';
import {
  PaymentProvider,
  PaymentProviderSelector,
  providerSettingName,
} from './payment-provider';
import { MockPaymentProvider } from './providers/mock.provider';
import type { PaymentDocument } from './schemas/payment.schema';

function fakeProvider(
  name: string,
  ledgerAccount: PaymentProvider['ledgerAccount'] = 'gateway_clearing',
): PaymentProvider {
  return {
    name,
    ledgerAccount,
    prepare: jest.fn().mockResolvedValue({ data: undefined }),
    start: jest.fn(),
  };
}

function handler(purpose: string, defaultProvider?: string): PaymentHandler {
  return {
    purpose,
    description: `Test ${purpose}`,
    defaultProvider,
    canStart: jest.fn().mockResolvedValue(undefined),
    onPaid: jest.fn().mockResolvedValue(undefined),
  };
}

describe('providerSettingName', () => {
  it('names the setting for a purpose, and for a platform', () => {
    expect(providerSettingName('translation_minutes')).toBe(
      'PAYMENT_PROVIDER_TRANSLATION_MINUTES',
    );
    expect(providerSettingName('translation_minutes', 'ios')).toBe(
      'PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS',
    );
  });
});

describe('PaymentProviderSelector', () => {
  const edfapay = fakeProvider('edfapay', 'gateway_clearing');
  const mock = fakeProvider('mock', 'simulation_funding');
  const apple = fakeProvider('apple', 'card_settlement');
  let settings: Record<string, string>;
  let registry: PaymentHandlerRegistry;
  let selector: PaymentProviderSelector;

  beforeEach(() => {
    settings = {};
    const config = {
      get: jest.fn((key: string) => settings[key]),
    } as unknown as ConfigService;
    registry = new PaymentHandlerRegistry();
    registry.register(handler('wallet_top_up', 'edfapay'));
    registry.register(handler('translation_minutes'));
    selector = new PaymentProviderSelector(
      [edfapay, mock, apple],
      registry,
      config,
    );
  });

  describe('select', () => {
    it('uses the handler default when nothing is set', () => {
      expect(selector.select('wallet_top_up')).toBe(edfapay);
      expect(selector.select('wallet_top_up', 'ios')).toBe(edfapay);
    });

    it('prefers the setting for the purpose over the default', () => {
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP = 'mock';

      expect(selector.select('wallet_top_up')).toBe(mock);
      expect(selector.select('wallet_top_up', 'android')).toBe(mock);
    });

    it('prefers the setting for the platform over the purpose', () => {
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES = 'mock';
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';

      expect(selector.select('translation_minutes', 'ios')).toBe(apple);
      expect(selector.select('translation_minutes', 'android')).toBe(mock);
      expect(selector.select('translation_minutes')).toBe(mock);
    });

    it('reads the name without case or spaces', () => {
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES = ' Mock ';

      expect(selector.select('translation_minutes')).toBe(mock);
    });

    it('skips an empty setting', () => {
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP = '';

      expect(selector.select('wallet_top_up')).toBe(edfapay);
    });

    it('finds the provider of an existing payment by its saved name', () => {
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP = 'mock';

      expect(selector.byName('edfapay')).toBe(edfapay);
      expect(selector.byName('apple')).toBe(apple);
      expect(selector.byName('retired')).toBeUndefined();
    });

    it('names the ledger account of the provider saved on a payment', () => {
      // A setting changed since the payment started does not matter.
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP = 'mock';
      const savedWith = (provider: string) =>
        ({ provider }) as unknown as PaymentDocument;

      expect(selector.ledgerAccountOf(savedWith('edfapay'))).toBe(
        'gateway_clearing',
      );
      expect(selector.ledgerAccountOf(savedWith('mock'))).toBe(
        'simulation_funding',
      );
    });

    it('refuses a payment whose provider this server does not have', () => {
      const payment = { provider: 'retired' } as unknown as PaymentDocument;

      const error = (() => {
        try {
          return selector.ledgerAccountOf(payment);
        } catch (e) {
          return e;
        }
      })();

      expect(error).toBeInstanceOf(PaymentHandlerRefusal);
      expect(error).toMatchObject({
        code: 'UNKNOWN_PROVIDER',
        message: 'This server has no payment provider "retired"',
      });
    });

    it.each([
      ['no provider', {}],
      ['an unknown provider', { PAYMENT_PROVIDER_TRANSLATION_MINUTES: 'x' }],
    ])('answers 503 for %s', (_label, values) => {
      Object.assign(settings, values);

      expect(() => selector.select('translation_minutes')).toThrow(
        new ServiceUnavailableException(
          'No payment provider is configured for this payment',
        ),
      );
    });
  });

  describe('startup check', () => {
    it('passes with known providers', () => {
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES = 'mock';
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';

      expect(() => selector.onApplicationBootstrap()).not.toThrow();
    });

    it('passes for a purpose with no provider: it answers 503 instead', () => {
      expect(() => selector.onApplicationBootstrap()).not.toThrow();
    });

    it.each([
      'PAYMENT_PROVIDER_WALLET_TOP_UP',
      'PAYMENT_PROVIDER_WALLET_TOP_UP_ANDROID',
      'PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS',
    ])('refuses an unknown provider in %s', (setting) => {
      settings[setting] = 'stripe';

      expect(() => selector.onApplicationBootstrap()).toThrow(
        `${setting} names an unknown payment provider "stripe"`,
      );
    });

    it('refuses an unknown default provider', () => {
      registry.register(handler('gift_cards', 'stripe'));

      expect(() => selector.onApplicationBootstrap()).toThrow(
        'The default provider of "gift_cards" names an unknown payment provider "stripe"',
      );
    });

    describe('in production', () => {
      beforeEach(() => {
        settings.NODE_ENV = 'production';
      });

      it('passes without mock', () => {
        settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';

        expect(() => selector.onApplicationBootstrap()).not.toThrow();
      });

      it.each([
        'PAYMENT_PROVIDER_WALLET_TOP_UP',
        'PAYMENT_PROVIDER_TRANSLATION_MINUTES',
        'PAYMENT_PROVIDER_TRANSLATION_MINUTES_ANDROID',
      ])('refuses mock in %s', (setting) => {
        settings[setting] = 'mock';

        expect(() => selector.onApplicationBootstrap()).toThrow(
          `${setting} names the mock payment provider, which is refused in production`,
        );
      });

      it('refuses mock as a default provider', () => {
        registry.register(handler('gift_cards', 'mock'));

        expect(() => selector.onApplicationBootstrap()).toThrow(
          'The default provider of "gift_cards" names the mock payment provider, which is refused in production',
        );
      });
    });

    it('allows mock outside production', () => {
      settings.NODE_ENV = 'staging';
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP = 'mock';

      expect(() => selector.onApplicationBootstrap()).not.toThrow();
    });
  });
});

describe('PaymentProviderSelector with a store provider', () => {
  let settings: Record<string, string>;
  let registry: PaymentHandlerRegistry;
  let appStore: PaymentProvider & { assertReady: jest.Mock };
  let selector: PaymentProviderSelector;

  const seller = (purpose: string, defaultProvider?: string) => ({
    ...handler(purpose, defaultProvider),
    productForStore: jest.fn().mockResolvedValue(null),
  });

  beforeEach(() => {
    settings = {};
    appStore = {
      ...fakeProvider('apple', 'apple_clearing'),
      platforms: ['ios'],
      store: 'apple',
      expiresQuietly: true,
      ledgerAccountFor: (payment: PaymentDocument) =>
        payment.storeEnvironment === 'Sandbox'
          ? 'simulation_funding'
          : 'apple_clearing',
      assertReady: jest.fn(),
    };
    registry = new PaymentHandlerRegistry();
    registry.register(handler('wallet_top_up', 'edfapay'));
    registry.register(seller('translation_minutes'));
    selector = new PaymentProviderSelector(
      [fakeProvider('edfapay'), appStore],
      registry,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
    );
  });

  describe('startup check', () => {
    it('passes for iPhone, and checks the provider is set up, once', () => {
      registry.register(seller('gift_cards'));
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';
      settings.PAYMENT_PROVIDER_GIFT_CARDS_IOS = 'apple';

      expect(() => selector.onApplicationBootstrap()).not.toThrow();
      expect(appStore.assertReady).toHaveBeenCalledTimes(1);
    });

    it('does not check a provider that nothing selects', () => {
      selector.onApplicationBootstrap();

      expect(appStore.assertReady).not.toHaveBeenCalled();
    });

    it('refuses to start when the selected provider is not set up', () => {
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';
      appStore.assertReady.mockImplementation(() => {
        throw new Error('APPLE_BUNDLE_ID is not set');
      });

      expect(() => selector.onApplicationBootstrap()).toThrow(
        'APPLE_BUNDLE_ID is not set',
      );
    });

    it.each([
      'PAYMENT_PROVIDER_TRANSLATION_MINUTES',
      'PAYMENT_PROVIDER_TRANSLATION_MINUTES_ANDROID',
    ])('refuses it in %s, a setting not only for iPhone', (setting) => {
      settings[setting] = 'apple';

      expect(() => selector.onApplicationBootstrap()).toThrow(
        `${setting} names the apple payment provider, which serves only ios: name it in PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS instead`,
      );
      expect(appStore.assertReady).not.toHaveBeenCalled();
    });

    it('refuses it as a default provider, which serves every platform', () => {
      registry.register(seller('gift_cards', 'apple'));

      expect(() => selector.onApplicationBootstrap()).toThrow(
        'The default provider of "gift_cards" names the apple payment provider, which serves only ios',
      );
    });

    it('refuses it for a purpose whose handler cannot sell through a store', () => {
      settings.PAYMENT_PROVIDER_WALLET_TOP_UP_IOS = 'apple';

      expect(() => selector.onApplicationBootstrap()).toThrow(
        'PAYMENT_PROVIDER_WALLET_TOP_UP_IOS names the apple payment provider, but the "wallet_top_up" handler cannot sell through it: it has no productForStore',
      );
    });
  });

  it('names the ledger account of each payment when the provider decides it', () => {
    const payment = (storeEnvironment?: string) =>
      ({ provider: 'apple', storeEnvironment }) as unknown as PaymentDocument;

    expect(selector.ledgerAccountOf(payment('Production'))).toBe(
      'apple_clearing',
    );
    expect(selector.ledgerAccountOf(payment('Sandbox'))).toBe(
      'simulation_funding',
    );
    expect(selector.ledgerAccountOf(payment())).toBe('apple_clearing');
  });

  it('lists the providers whose unpaid payments expire with no alert', () => {
    expect(selector.quietProviderNames()).toEqual(['apple']);
  });

  it('lists the purposes some platform sells through a provider', () => {
    expect(selector.purposesSoldThrough('apple')).toEqual([]);
    settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';

    expect(selector.purposesSoldThrough('apple')).toEqual([
      'translation_minutes',
    ]);
    expect(selector.purposesSoldThrough('edfapay')).toEqual(['wallet_top_up']);
  });
});

describe('MockPaymentProvider', () => {
  const payment = { _id: 'payment-1' } as unknown as PaymentDocument;
  const withNodeEnv = (nodeEnv?: string) =>
    new MockPaymentProvider({
      get: jest.fn((key: string) => (key === 'NODE_ENV' ? nodeEnv : undefined)),
    } as unknown as ConfigService);

  it('pays from the test-money account, never from real money', () => {
    expect(withNodeEnv('staging').ledgerAccount).toBe('simulation_funding');
  });

  it('reports the payment paid at once', async () => {
    await expect(withNodeEnv('staging').start(payment)).resolves.toEqual({
      kind: 'paid',
      providerStatus: 'paid',
      providerTransactionId: 'mock-payment-1',
    });
  });

  it.each(['development', 'test', 'staging', undefined])(
    'can start a payment when NODE_ENV is %s',
    async (nodeEnv) => {
      await expect(withNodeEnv(nodeEnv).prepare()).resolves.toEqual({
        data: undefined,
      });
    },
  );

  it('refuses a payment in production', async () => {
    await expect(withNodeEnv('production').prepare()).rejects.toThrow(
      new ServiceUnavailableException(
        'The mock payment provider is refused in production',
      ),
    );
  });
});
