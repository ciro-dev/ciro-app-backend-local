import type { Provider, Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentHandlerRegistry } from '../../payments/payment-handler';
import { PaymentProviderSelector } from '../../payments/payment-provider';
import { PaymentsModule } from '../../payments/payments.module';
import { PaymentsService } from '../../payments/payments.service';
import { Payment } from '../../payments/schemas/payment.schema';
import { UsersService } from '../../users/users.service';
import { WalletService } from '../../wallet/wallet.service';
import { CiroFuelPaymentModule } from './ciro-fuel-payment.module';

const declared = <T>(key: string, module: Type): T[] =>
  (Reflect.getMetadata(key, module) as T[] | undefined) ?? [];

/**
 * The real providers of both modules, with the database, HTTP and wallet
 * replaced, and the startup hooks run as the server runs them.
 */
async function boot(settings: Record<string, string>): Promise<TestingModule> {
  const modules = [PaymentsModule, CiroFuelPaymentModule];
  const moduleRef = await Test.createTestingModule({
    controllers: modules.flatMap((m) =>
      declared<Type>(MODULE_METADATA.CONTROLLERS, m),
    ),
    providers: [
      ...modules.flatMap((m) =>
        declared<Provider>(MODULE_METADATA.PROVIDERS, m),
      ),
      { provide: getModelToken(Payment.name), useValue: {} },
      { provide: HttpService, useValue: {} },
      { provide: UsersService, useValue: {} },
      { provide: WalletService, useValue: {} },
      {
        provide: ConfigService,
        useValue: {
          get: (key: string, fallback?: unknown) => settings[key] ?? fallback,
        },
      },
    ],
  }).compile();
  return moduleRef.init();
}

describe('CiroFuelPaymentModule with PaymentsModule', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('exports what the fuel module uses', () => {
    expect(declared(MODULE_METADATA.EXPORTS, PaymentsModule)).toEqual(
      expect.arrayContaining([PaymentsService, PaymentHandlerRegistry]),
    );
    expect(declared(MODULE_METADATA.IMPORTS, CiroFuelPaymentModule)).toContain(
      PaymentsModule,
    );
  });

  it('registers wallet top-up at startup, paid through EdfaPay by default', async () => {
    moduleRef = await boot({});

    expect(moduleRef.get(PaymentHandlerRegistry).purposes()).toEqual([
      'wallet_top_up',
    ]);
    expect(
      moduleRef.get(PaymentProviderSelector).select('wallet_top_up').name,
    ).toBe('edfapay');
  });

  it('starts with mock outside production', async () => {
    moduleRef = await boot({
      NODE_ENV: 'staging',
      PAYMENT_PROVIDER_WALLET_TOP_UP: 'mock',
    });

    expect(
      moduleRef.get(PaymentProviderSelector).select('wallet_top_up').name,
    ).toBe('mock');
  });

  it('refuses to start in production with mock', async () => {
    await expect(
      boot({ NODE_ENV: 'production', PAYMENT_PROVIDER_WALLET_TOP_UP: 'mock' }),
    ).rejects.toThrow(
      'PAYMENT_PROVIDER_WALLET_TOP_UP names the mock payment provider, which is refused in production',
    );
  });

  it('refuses to start with an unknown provider', async () => {
    await expect(
      boot({ PAYMENT_PROVIDER_WALLET_TOP_UP_IOS: 'stripe' }),
    ).rejects.toThrow(
      'PAYMENT_PROVIDER_WALLET_TOP_UP_IOS names an unknown payment provider "stripe"',
    );
  });
});
