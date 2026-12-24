import type { ConfigService } from '@nestjs/config';
import { PaymentStatus } from '../../payments/enums/payment-status.enum';
import type { PaymentsService } from '../../payments/payments.service';
import type {
  ServiceProductsService,
  ServiceProductView,
} from '../../subscriptions/service-products.service';
import type { TranslationCreditsService } from './translation-credits.service';
import { TranslationPackagesService } from './translation-packages.service';

const KEY = '4b1f5f0e-6c0a-4b0e-9d0a-0f4c2f1f7c11';

const product = (changes: Partial<ServiceProductView>): ServiceProductView => ({
  id: 'p1',
  service: 'translation',
  name: 'Small',
  type: 'pack',
  units: 3600,
  priceHalalas: 1500,
  appleProductId: null,
  active: true,
  sortOrder: 0,
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...changes,
});

describe('TranslationPackagesService', () => {
  let settings: Record<string, string>;
  let products: ServiceProductView[];
  let start: jest.Mock;
  let service: TranslationPackagesService;

  beforeEach(() => {
    settings = {
      NODE_ENV: 'staging',
      PAYMENT_PROVIDER_TRANSLATION_MINUTES: 'mock',
    };
    products = [
      product({}),
      product({ id: 'p2', name: 'Big', units: 7200, appleProductId: 'big' }),
      product({ id: 'p3', type: 'monthly' }),
    ];
    start = jest.fn().mockResolvedValue({
      paymentId: 'pay1',
      status: PaymentStatus.COMPLETED,
      next: { kind: 'none' },
      payment: { payerEmail: 'secret' },
    });
    service = new TranslationPackagesService(
      {
        listActive: () => Promise.resolve(products.filter((p) => p.active)),
        findForService: (id: string) =>
          Promise.resolve(products.find((p) => p.id === id) ?? null),
      } as unknown as ServiceProductsService,
      { start } as unknown as PaymentsService,
      {
        remainingSeconds: () => Promise.resolve(3700),
      } as unknown as TranslationCreditsService,
      { get: (name: string) => settings[name] } as unknown as ConfigService,
    );
  });

  describe('list', () => {
    const ids = async (platform?: 'ios' | 'android') =>
      (await service.list(platform)).map((p) => p.packageId);

    it('shows packs only, in the shape of the contract', async () => {
      await expect(service.list()).resolves.toEqual([
        {
          packageId: 'p1',
          name: 'Small',
          minutes: 60,
          priceHalalas: 1500,
          appleProductId: null,
        },
        {
          packageId: 'p2',
          name: 'Big',
          minutes: 120,
          priceHalalas: 1500,
          appleProductId: 'big',
        },
      ]);
    });

    it('shows an iPhone only what Apple sells', async () => {
      await expect(ids('ios')).resolves.toEqual(['p2']);
      await expect(ids('android')).resolves.toEqual(['p1', 'p2']);
    });

    it('is empty until a provider is set', async () => {
      delete settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES;
      await expect(ids()).resolves.toEqual([]);
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS = 'apple';
      await expect(ids()).resolves.toEqual([]);
      await expect(ids('ios')).resolves.toEqual(['p2']);
    });

    it('is empty in production with the mock', async () => {
      settings.NODE_ENV = 'production';
      await expect(ids()).resolves.toEqual([]);
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES = ' Mock ';
      await expect(ids()).resolves.toEqual([]);
      settings.PAYMENT_PROVIDER_TRANSLATION_MINUTES = 'edfapay';
      await expect(ids()).resolves.toEqual(['p1', 'p2']);
    });
  });

  describe('purchase', () => {
    const buy = (changes: object = {}) =>
      service.purchase(
        'u1',
        { packageId: 'p1', shownPriceHalalas: 1500, ...changes },
        KEY,
        '1.2.3.4',
      );

    it('starts a payment of the price of the package', async () => {
      await expect(buy()).resolves.toEqual({
        paymentId: 'pay1',
        status: 'completed',
        next: { kind: 'none' },
        remainingSeconds: 3700,
      });
      expect(start.mock.calls).toEqual([
        [
          {
            userId: 'u1',
            purpose: 'translation_minutes',
            referenceId: 'p1',
            amountHalalas: 1500,
            idempotencyKey: KEY,
            platform: undefined,
            payerIp: '1.2.3.4',
          },
        ],
      ]);
    });

    it.each([
      ['the price changed', { shownPriceHalalas: 1400 }, {}],
      ['the package was turned off', {}, { active: false }],
      ['the package is a monthly plan', {}, { type: 'monthly' as const }],
    ])('charges nothing when %s', async (_why, request, change) => {
      products[0] = product(change);
      await expect(buy(request)).rejects.toMatchObject({
        status: 409,
        response: { error: 'price_changed' },
      });
      expect(start).not.toHaveBeenCalled();
    });

    it('does not compare the price on iPhone, where Apple sets it', async () => {
      await buy({ packageId: 'p2', shownPriceHalalas: 1999, platform: 'ios' });
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ amountHalalas: 1500, platform: 'ios' }),
      );
    });

    it('does not sell an iPhone what Apple does not sell', async () => {
      await expect(buy({ platform: 'ios' })).rejects.toMatchObject({
        status: 409,
      });
    });

    it('refuses a package that never existed', async () => {
      await expect(buy({ packageId: 'p9' })).rejects.toMatchObject({
        status: 404,
      });
    });

    it.each([
      [PaymentStatus.INITIATING, 'pending'],
      [PaymentStatus.PENDING, 'pending'],
      [PaymentStatus.NEEDS_REVIEW, 'pending'],
      [PaymentStatus.COMPLETED, 'completed'],
      [PaymentStatus.FAILED, 'failed'],
      [PaymentStatus.REFUNDED, 'failed'],
    ])('shows the app a %s payment as %s', async (status, shown) => {
      start.mockResolvedValue({ paymentId: 'pay1', status, next: {} });
      await expect(buy()).resolves.toMatchObject({ status: shown });
    });
  });
});
