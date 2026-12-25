import { Logger } from '@nestjs/common';
import type { Provider, Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { HttpService } from '@nestjs/axios';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { PaymentHandlerRegistry } from '../../payments/payment-handler';
import { PaymentProviderSelector } from '../../payments/payment-provider';
import {
  DEFAULT_PAYMENTS_CONFIG,
  PAYMENTS_CONFIG,
  PAYMENTS_QUEUE,
} from '../../payments/payments.config';
import { PaymentsAdminController } from '../../payments/payments-admin.controller';
import { PaymentsModule } from '../../payments/payments.module';
import { PaymentsService } from '../../payments/payments.service';
import { PaymentsSweepProcessor } from '../../payments/payments-sweep.processor';
import { PaymentsWebhookController } from '../../payments/payments-webhook.controller';
import { PaymentsController } from '../../payments/payments.controller';
import { Payment } from '../../payments/schemas/payment.schema';
import { StoreAccountToken } from '../../payments/schemas/store-account-token.schema';
import { PushService } from '../../notifications/push.service';
import { UsersRepository } from '../../users/users.repository';
import { UsersService } from '../../users/users.service';
import { WalletService } from '../../wallet/wallet.service';
import { CiroFuelPaymentController } from './ciro-fuel-payment.controller';
import { CiroFuelPaymentModule } from './ciro-fuel-payment.module';
import { WalletRefundRequest } from './schemas/wallet-refund-request.schema';
import { WalletRefundsAdminController } from './wallet-refunds-admin.controller';
import { WalletRefundsService } from './wallet-refunds.service';

const declared = <T>(key: string, module: Type): T[] =>
  (Reflect.getMetadata(key, module) as T[] | undefined) ?? [];

let queue: { upsertJobScheduler: jest.Mock };

/**
 * The real providers of both modules, with the database, HTTP, wallet,
 * alerts and queue replaced, and the startup hooks run as the server runs
 * them.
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
      { provide: getModelToken(StoreAccountToken.name), useValue: {} },
      { provide: getModelToken(WalletRefundRequest.name), useValue: {} },
      { provide: HttpService, useValue: {} },
      { provide: UsersService, useValue: {} },
      { provide: UsersRepository, useValue: {} },
      { provide: PushService, useValue: {} },
      { provide: WalletService, useValue: {} },
      { provide: OpsAlertService, useValue: { alert: jest.fn() } },
      { provide: getQueueToken(PAYMENTS_QUEUE), useValue: queue },
      {
        provide: ConfigService,
        useValue: {
          get: (key: string, fallback?: unknown) => settings[key] ?? fallback,
        },
      },
      { provide: 'REDIS_CLIENT', useValue: {} },
    ],
  }).compile();
  return moduleRef.init();
}

describe('CiroFuelPaymentModule with PaymentsModule', () => {
  let moduleRef: TestingModule | undefined;

  beforeEach(() => {
    queue = { upsertJobScheduler: jest.fn().mockResolvedValue(undefined) };
  });

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
    jest.restoreAllMocks();
  });

  it('exports what the fuel module uses', () => {
    expect(declared(MODULE_METADATA.EXPORTS, PaymentsModule)).toEqual(
      expect.arrayContaining([PaymentsService, PaymentHandlerRegistry]),
    );
    expect(declared(MODULE_METADATA.IMPORTS, CiroFuelPaymentModule)).toContain(
      PaymentsModule,
    );
  });

  it('serves the callback, admin and top-up routes', async () => {
    moduleRef = await boot({});

    expect(declared(MODULE_METADATA.CONTROLLERS, PaymentsModule)).toEqual([
      PaymentsController,
      PaymentsWebhookController,
      PaymentsAdminController,
    ]);
    expect(moduleRef.get(PaymentsAdminController)).toBeDefined();
    expect(moduleRef.get(CiroFuelPaymentController)).toBeDefined();
    expect(moduleRef.get(WalletRefundsAdminController)).toBeDefined();
  });

  it('exports wallet refunds, which account deletion uses', () => {
    expect(declared(MODULE_METADATA.EXPORTS, CiroFuelPaymentModule)).toEqual([
      WalletRefundsService,
    ]);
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

  it('refuses to start when Apple sells a purpose that cannot sell through it', async () => {
    await expect(
      boot({
        PAYMENT_PROVIDER_WALLET_TOP_UP_IOS: 'apple',
        APPLE_BUNDLE_ID: 'com.example.app',
      }),
    ).rejects.toThrow('it has no productForStore');
  });

  it('schedules the recovery job at startup, every 5 minutes by default', async () => {
    moduleRef = await boot({});

    expect(moduleRef.get(PaymentsSweepProcessor)).toBeDefined();
    expect(moduleRef.get(PAYMENTS_CONFIG)).toEqual(DEFAULT_PAYMENTS_CONFIG);
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'payments-sweep',
      { every: 300_000 },
      {
        name: 'sweep',
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    );
  });

  it('reads the recovery settings, and keeps the default for a bad one', async () => {
    moduleRef = await boot({
      PAYMENTS_SWEEP_INTERVAL_MS: '60000',
      PAYMENTS_MAX_CREDIT_ATTEMPTS: '3',
      PAYMENTS_EXPIRE_AFTER_MS: 'soon',
    });

    expect(moduleRef.get(PAYMENTS_CONFIG)).toEqual({
      ...DEFAULT_PAYMENTS_CONFIG,
      sweepIntervalMs: 60_000,
      maxCreditAttempts: 3,
    });
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'payments-sweep',
      { every: 60_000 },
      expect.anything(),
    );
  });

  it('still starts when the recovery job cannot be scheduled', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    queue.upsertJobScheduler.mockRejectedValue(new Error('Redis is down'));

    moduleRef = await boot({});

    expect(moduleRef.get(PaymentsService)).toBeDefined();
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
