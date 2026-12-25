import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { PaymentStatus } from '../enums/payment-status.enum';
import {
  PaymentHandlerRegistry,
  type PaymentHandler,
} from '../payment-handler';
import {
  PaymentChangedMeanwhileError,
  type PaymentRefundsService,
} from '../payment-refunds.service';
import type { PaymentsRepository } from '../payments.repository';
import type { PaymentsService } from '../payments.service';
import type { UsersRepository } from '../../users/users.repository';
import type { StoreAccountTokensRepository } from '../store-account-tokens.repository';
import type { AppleConfig } from './apple.config';
import { AppleTransactionsService } from './apple-transactions.service';
import type {
  AppleNotification,
  AppleTransaction,
  AppleVerifier,
} from './apple-verifier';

const USER = '507f1f77bcf86cd799439011';
const OTHER_USER = '64b7f0c2a1d3e4f5a6b7c8d9';
const TOKEN = '6f1c1b4e-9a0d-4d55-8b43-3d8f9f1f2a10';
const PAYMENT_ID = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const NAMED_ID = '0d6c3b5e-7f0a-4b8e-9a51-2c4e6f8a0b1c';
const TRANSACTION_ID = '2000000123';

const transaction = (
  changes: Partial<AppleTransaction> = {},
): AppleTransaction => ({
  transactionId: TRANSACTION_ID,
  productId: 'minutes.60',
  environment: 'Sandbox',
  appAccountToken: TOKEN,
  type: 'Consumable',
  quantity: 1,
  price: 14990,
  currency: 'SAR',
  ...changes,
});

const openPayment = {
  _id: PAYMENT_ID,
  orderId: 'order-1',
  user: USER,
  purpose: 'translation_minutes',
  provider: 'apple',
  amountHalalas: 1500,
  status: PaymentStatus.PENDING,
  storeProductId: 'minutes.60',
  storeAccountToken: TOKEN,
};
const paidPayment = {
  ...openPayment,
  paidAt: new Date('2026-12-20T10:00:00Z'),
  providerTransactionId: TRANSACTION_ID,
  providerStatus: 'purchased',
};
const completedPayment = { ...paidPayment, status: PaymentStatus.COMPLETED };

describe('AppleTransactionsService', () => {
  let verifier: { verifyTransaction: jest.Mock; verifyNotification: jest.Mock };
  let config: AppleConfig;
  let tokens: { userIdFor: jest.Mock };
  let repository: {
    findByProviderTransaction: jest.Mock;
    findOpenStorePayment: jest.Mock;
    attachStoreTransaction: jest.Mock;
    createStorePurchase: jest.Mock;
  };
  let payments: { retrySettlement: jest.Mock };
  let refunds: { record: jest.Mock; reverseLatest: jest.Mock };
  let handler: {
    purpose: string;
    description: string;
    canStart: jest.Mock;
    onPaid: jest.Mock;
    productForStore: jest.Mock;
    appFields: jest.Mock;
  };
  let alert: jest.Mock;
  let users: { findById: jest.Mock };
  let warn: jest.SpyInstance;
  let service: AppleTransactionsService;

  const nothingChanged = () => {
    expect(repository.attachStoreTransaction).not.toHaveBeenCalled();
    expect(repository.createStorePurchase).not.toHaveBeenCalled();
    expect(payments.retrySettlement).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    verifier = {
      verifyTransaction: jest.fn().mockResolvedValue(transaction()),
      verifyNotification: jest.fn(),
    };
    config = {
      bundleId: 'com.example.app',
      sandboxUserIds: new Set(),
      production: false,
      problems: [],
    };
    tokens = { userIdFor: jest.fn().mockResolvedValue(USER) };
    repository = {
      findByProviderTransaction: jest.fn().mockResolvedValue(null),
      findOpenStorePayment: jest.fn().mockResolvedValue(openPayment),
      attachStoreTransaction: jest.fn().mockResolvedValue(paidPayment),
      createStorePurchase: jest.fn().mockResolvedValue(paidPayment),
    };
    payments = {
      retrySettlement: jest.fn().mockResolvedValue(completedPayment),
    };
    refunds = {
      record: jest.fn().mockResolvedValue({}),
      reverseLatest: jest.fn().mockResolvedValue({}),
    };
    handler = {
      purpose: 'translation_minutes',
      description: 'Ciro translation minutes',
      canStart: jest.fn(),
      onPaid: jest.fn(),
      productForStore: jest
        .fn()
        .mockResolvedValue({ referenceId: 'p1', amountHalalas: 1500 }),
      appFields: jest.fn().mockResolvedValue({ remainingSeconds: 3700 }),
    };
    const registry = new PaymentHandlerRegistry();
    registry.register(handler as PaymentHandler);
    alert = jest.fn().mockResolvedValue(undefined);
    users = { findById: jest.fn() };
    service = new AppleTransactionsService(
      verifier as AppleVerifier,
      config,
      tokens as unknown as StoreAccountTokensRepository,
      repository as unknown as PaymentsRepository,
      payments as unknown as PaymentsService,
      refunds as unknown as PaymentRefundsService,
      registry,
      { alert } as unknown as OpsAlertService,
      users as unknown as UsersRepository,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('submit', () => {
    const submit = (paymentId?: string) =>
      service.submit(USER, 'signed-transaction', paymentId);

    it('saves the transaction on the payment the app named, and credits it', async () => {
      await expect(submit(NAMED_ID)).resolves.toEqual({
        remainingSeconds: 3700,
        paymentId: PAYMENT_ID,
        status: 'completed',
      });
      expect(verifier.verifyTransaction).toHaveBeenCalledWith(
        'signed-transaction',
      );
      expect(tokens.userIdFor).toHaveBeenCalledWith(TOKEN);
      expect(repository.findByProviderTransaction).toHaveBeenCalledWith(
        'apple',
        TRANSACTION_ID,
      );
      expect(repository.findOpenStorePayment.mock.calls).toEqual([
        [USER, 'apple', 'minutes.60', NAMED_ID],
      ]);
      expect(repository.attachStoreTransaction).toHaveBeenCalledWith(
        PAYMENT_ID,
        'apple',
        {
          transactionId: TRANSACTION_ID,
          environment: 'Sandbox',
          priceMilli: 14990,
          currency: 'SAR',
          providerStatus: 'purchased',
          at: expect.any(Date) as Date,
        },
      );
      expect(payments.retrySettlement).toHaveBeenCalledWith(paidPayment);
      expect(handler.appFields).toHaveBeenCalledWith(USER);
      expect(repository.createStorePurchase).not.toHaveBeenCalled();
    });

    it('uses the oldest open payment when the named one is not open', async () => {
      repository.findOpenStorePayment
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(openPayment);

      await submit(NAMED_ID);

      expect(repository.findOpenStorePayment.mock.calls).toEqual([
        [USER, 'apple', 'minutes.60', NAMED_ID],
        [USER, 'apple', 'minutes.60'],
      ]);
      expect(repository.attachStoreTransaction).toHaveBeenCalledWith(
        PAYMENT_ID,
        'apple',
        expect.anything(),
      );
    });

    it('answers a repeat as before, and credits nothing again', async () => {
      repository.findByProviderTransaction.mockResolvedValue(completedPayment);

      await expect(submit()).resolves.toEqual({
        remainingSeconds: 3700,
        paymentId: PAYMENT_ID,
        status: 'completed',
      });
      expect(repository.findOpenStorePayment).not.toHaveBeenCalled();
      nothingChanged();
    });

    it('credits again a saved transaction whose credit failed before', async () => {
      repository.findByProviderTransaction.mockResolvedValue(paidPayment);

      await expect(submit()).resolves.toMatchObject({ status: 'completed' });
      expect(payments.retrySettlement).toHaveBeenCalledWith(paidPayment);
      expect(repository.attachStoreTransaction).not.toHaveBeenCalled();
    });

    it('shows a saved transaction in review as pending', async () => {
      repository.findByProviderTransaction.mockResolvedValue({
        ...paidPayment,
        status: PaymentStatus.NEEDS_REVIEW,
      });

      await expect(submit()).resolves.toMatchObject({ status: 'pending' });
      expect(payments.retrySettlement).not.toHaveBeenCalled();
    });

    it('creates a payment for a transaction that has none, priced as its package', async () => {
      repository.findOpenStorePayment.mockResolvedValue(null);

      await expect(submit()).resolves.toMatchObject({ status: 'completed' });
      expect(handler.productForStore).toHaveBeenCalledWith(
        'apple',
        'minutes.60',
      );
      expect(repository.createStorePurchase).toHaveBeenCalledWith({
        id: expect.any(String) as string,
        userId: USER,
        purpose: 'translation_minutes',
        referenceId: 'p1',
        amountHalalas: 1500,
        provider: 'apple',
        platform: 'ios',
        idempotencyKey: `apple:${TRANSACTION_ID}`,
        orderId: expect.any(String) as string,
        storeProductId: 'minutes.60',
        storeAccountToken: TOKEN,
        transaction: expect.objectContaining({
          transactionId: TRANSACTION_ID,
        }) as object,
      });
      expect(payments.retrySettlement).toHaveBeenCalledWith(paidPayment);
    });

    it('finds the package even when Apple no longer sells new purchases', async () => {
      // The lookup reads the handlers, not PAYMENT_PROVIDER_* settings.
      repository.findOpenStorePayment.mockResolvedValue(null);
      handler.productForStore.mockResolvedValueOnce({
        referenceId: 'p1',
        amountHalalas: 1500,
      });

      await expect(submit()).resolves.toMatchObject({ status: 'completed' });
      expect(repository.createStorePurchase).toHaveBeenCalledTimes(1);
    });

    it('creates a payment when the open one expired meanwhile', async () => {
      repository.findOpenStorePayment
        .mockResolvedValueOnce(openPayment)
        .mockResolvedValueOnce(null);
      repository.attachStoreTransaction.mockResolvedValue(null);

      await submit();

      expect(repository.attachStoreTransaction).toHaveBeenCalledTimes(1);
      expect(repository.createStorePurchase).toHaveBeenCalledTimes(1);
    });

    it('stops trying open payments after three that changed first', async () => {
      repository.attachStoreTransaction.mockResolvedValue(null);

      await submit();

      expect(repository.attachStoreTransaction).toHaveBeenCalledTimes(3);
      expect(repository.createStorePurchase).toHaveBeenCalledTimes(1);
    });

    it('uses the payment of a parallel request that saved the transaction first', async () => {
      repository.attachStoreTransaction.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000 }),
      );
      repository.findByProviderTransaction
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(completedPayment);

      await expect(submit()).resolves.toMatchObject({
        paymentId: PAYMENT_ID,
        status: 'completed',
      });
      expect(repository.createStorePurchase).not.toHaveBeenCalled();
      expect(payments.retrySettlement).not.toHaveBeenCalled();
    });

    it('passes on a duplicate key that names no payment, and any other failure', async () => {
      const duplicate = Object.assign(new Error('E11000'), { code: 11000 });
      repository.attachStoreTransaction.mockRejectedValueOnce(duplicate);
      await expect(submit()).rejects.toBe(duplicate);

      const down = new Error('MongoDB is down');
      repository.attachStoreTransaction.mockRejectedValueOnce(down);
      await expect(submit()).rejects.toBe(down);
      expect(repository.createStorePurchase).not.toHaveBeenCalled();
    });

    it('answers 422 for a product no package sells, and saves nothing', async () => {
      repository.findOpenStorePayment.mockResolvedValue(null);
      handler.productForStore.mockResolvedValue(null);

      await expect(submit()).rejects.toMatchObject({ status: 422 });
      expect(repository.createStorePurchase).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('APPLE_PRODUCT_UNKNOWN'),
      );
      expect(alert).not.toHaveBeenCalled();
    });

    it('answers 409 for a refunded transaction that adds nothing', async () => {
      verifier.verifyTransaction.mockResolvedValue(
        transaction({ revocationDate: 1766000000000 }),
      );

      await expect(submit()).rejects.toThrow(ConflictException);
      nothingChanged();
    });

    describe('the account token', () => {
      it.each([
        ['an unknown token', TOKEN],
        ['no token', undefined],
      ])(
        'answers 422 for %s, with an alert in production',
        async (_why, token) => {
          config.production = true;
          verifier.verifyTransaction.mockResolvedValue(
            transaction({ appAccountToken: token }),
          );
          tokens.userIdFor.mockResolvedValue(null);

          await expect(submit()).rejects.toMatchObject({ status: 422 });
          expect(alert).toHaveBeenCalledWith(
            'APPLE_TRANSACTION_UNMATCHED',
            expect.any(String),
            expect.objectContaining({ transactionId: TRANSACTION_ID }),
          );
          expect(repository.findByProviderTransaction).not.toHaveBeenCalled();
          nothingChanged();
        },
      );

      it('only warns outside production', async () => {
        tokens.userIdFor.mockResolvedValue(null);

        await expect(submit()).rejects.toMatchObject({ status: 422 });
        expect(alert).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('APPLE_TRANSACTION_UNMATCHED'),
        );
      });

      it("answers 403 for another user's purchase, and changes nothing", async () => {
        tokens.userIdFor.mockResolvedValue(OTHER_USER);

        await expect(submit()).rejects.toMatchObject({ status: 403 });
        expect(alert).not.toHaveBeenCalled();
        nothingChanged();
      });
    });

    describe('the environment', () => {
      it('refuses real money outside production', async () => {
        verifier.verifyTransaction.mockResolvedValue(
          transaction({ environment: 'Production' }),
        );

        await expect(submit()).rejects.toMatchObject({ status: 403 });
        nothingChanged();
      });

      it('takes real money in production', async () => {
        config.production = true;
        verifier.verifyTransaction.mockResolvedValue(
          transaction({ environment: 'Production' }),
        );

        await expect(submit()).resolves.toMatchObject({ status: 'completed' });
      });

      it('takes sandbox money in production only from a test account', async () => {
        config.production = true;
        await expect(submit()).rejects.toMatchObject({ status: 403 });
        nothingChanged();

        config.sandboxUserIds = new Set([USER]);
        await expect(submit()).resolves.toMatchObject({ status: 'completed' });
        expect(repository.attachStoreTransaction).toHaveBeenCalledWith(
          PAYMENT_ID,
          'apple',
          expect.objectContaining({ environment: 'Sandbox' }),
        );
      });

      it('takes sandbox money in production from the number of the store reviewers', async () => {
        config.production = true;
        config.reviewPhoneNumber = '+966500000001';
        users.findById.mockResolvedValue({ phoneNumber: '+966500000002' });
        await expect(submit()).rejects.toMatchObject({ status: 403 });
        nothingChanged();

        users.findById.mockResolvedValue({ phoneNumber: '+966500000001' });
        await expect(submit()).resolves.toMatchObject({ status: 'completed' });
        expect(users.findById).toHaveBeenCalledWith(USER);
      });
    });

    it.each([
      ['a subscription', { type: 'Auto-Renewable Subscription' }],
      ['two at once', { quantity: 2 }],
      ['an unknown kind', { type: undefined }],
    ])('answers 422 for %s', async (_why, changes) => {
      config.production = true;
      verifier.verifyTransaction.mockResolvedValue(
        transaction({ environment: 'Production', ...changes }),
      );

      await expect(submit()).rejects.toMatchObject({ status: 422 });
      expect(alert).toHaveBeenCalledWith(
        'APPLE_TRANSACTION_UNSUPPORTED',
        expect.any(String),
        expect.objectContaining({ transactionId: TRANSACTION_ID }),
      );
      nothingChanged();
    });

    it("passes on the verifier's refusal, and changes nothing", async () => {
      verifier.verifyTransaction.mockRejectedValue(
        new BadRequestException("Apple's signature was refused"),
      );

      await expect(submit()).rejects.toMatchObject({ status: 400 });
      expect(tokens.userIdFor).not.toHaveBeenCalled();
      nothingChanged();
    });
  });

  describe('notify', () => {
    const notification = (
      changes: Partial<AppleNotification> = {},
    ): AppleNotification => ({
      notificationType: 'ONE_TIME_CHARGE',
      notificationUUID: 'n-1',
      environment: 'Sandbox',
      signedTransactionInfo: 'signed-transaction',
      ...changes,
    });
    const notify = (changes: Partial<AppleNotification> = {}) => {
      verifier.verifyNotification.mockResolvedValue(notification(changes));
      return service.notify('signed-payload');
    };

    it.each(['TEST', 'CONSUMPTION_REQUEST', 'REFUND_DECLINED', 'DID_RENEW'])(
      'only logs %s',
      async (notificationType) => {
        await expect(notify({ notificationType })).resolves.toBeUndefined();
        expect(verifier.verifyTransaction).not.toHaveBeenCalled();
      },
    );

    it('changes nothing for a notification with no transaction', async () => {
      await expect(
        notify({ signedTransactionInfo: undefined }),
      ).resolves.toBeUndefined();
      expect(verifier.verifyTransaction).not.toHaveBeenCalled();
    });

    it('credits a purchase the app never reported, for the user of its token', async () => {
      await expect(notify()).resolves.toBeUndefined();

      expect(verifier.verifyNotification).toHaveBeenCalledWith(
        'signed-payload',
      );
      expect(verifier.verifyTransaction).toHaveBeenCalledWith(
        'signed-transaction',
      );
      expect(repository.findOpenStorePayment.mock.calls).toEqual([
        [USER, 'apple', 'minutes.60'],
      ]);
      expect(payments.retrySettlement).toHaveBeenCalledWith(paidPayment);
    });

    it('answers success for what a retry cannot fix', async () => {
      tokens.userIdFor.mockResolvedValue(null);

      await expect(notify()).resolves.toBeUndefined();
      nothingChanged();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('changed nothing'),
      );
    });

    it('changes nothing when the transaction is from another environment', async () => {
      verifier.verifyTransaction.mockResolvedValue(
        transaction({ environment: 'Production' }),
      );

      await expect(notify()).resolves.toBeUndefined();
      expect(tokens.userIdFor).not.toHaveBeenCalled();
      nothingChanged();
    });

    it.each([
      ['a failure', new Error('MongoDB is down')],
      ['a 503', new ServiceUnavailableException('try again')],
      ['a payment that changed meanwhile', new PaymentChangedMeanwhileError()],
    ])('fails on %s, so Apple sends it again', async (_why, failure) => {
      payments.retrySettlement.mockRejectedValue(failure);

      await expect(notify()).rejects.toBe(failure);
    });

    it("passes on the verifier's refusal of the notification", async () => {
      verifier.verifyNotification.mockRejectedValue(
        new BadRequestException("Apple's signature was refused"),
      );

      await expect(service.notify('signed-payload')).rejects.toMatchObject({
        status: 400,
      });
    });

    describe('a refund', () => {
      const refunded = (changes: Partial<AppleTransaction> = {}) =>
        verifier.verifyTransaction.mockResolvedValue(
          transaction({
            revocationDate: 1766000000000,
            revocationType: 'REFUND_FULL',
            revocationPercentage: 100000,
            ...changes,
          }),
        );

      beforeEach(() => {
        repository.findByProviderTransaction.mockResolvedValue(
          completedPayment,
        );
        refunded();
      });

      it('refunds the whole payment, once per refund', async () => {
        await expect(
          notify({ notificationType: 'REFUND' }),
        ).resolves.toBeUndefined();

        expect(refunds.record).toHaveBeenCalledWith(PAYMENT_ID, {
          amountHalalas: 1500,
          providerReference: `apple-refund:${TRANSACTION_ID}:1766000000000`,
          reason: 'Refunded by Apple',
        });
        expect(tokens.userIdFor).not.toHaveBeenCalled();
      });

      it('reports a refund of a transaction no payment carries, and fails so Apple sends it again', async () => {
        config.production = true;
        repository.findByProviderTransaction.mockResolvedValue(null);

        await expect(
          notify({ notificationType: 'REFUND' }),
        ).rejects.toMatchObject({ status: 503 });
        expect(alert).toHaveBeenCalledWith(
          'APPLE_REFUND_UNMATCHED',
          expect.any(String),
          expect.objectContaining({ transactionId: TRANSACTION_ID }),
        );
        expect(refunds.record).not.toHaveBeenCalled();
      });

      it('changes nothing for a refund with no date', async () => {
        refunded({ revocationDate: undefined });

        await notify({ notificationType: 'REFUND' });

        expect(refunds.record).not.toHaveBeenCalled();
      });

      it.each([
        ['prorated', { revocationType: 'REFUND_PRORATED' }],
        ['half', { revocationPercentage: 50000 }],
      ])('leaves a %s refund to a person', async (_why, changes) => {
        refunded(changes);

        await notify({ notificationType: 'REFUND' });

        expect(refunds.record).not.toHaveBeenCalled();
        expect(alert).toHaveBeenCalledWith(
          'APPLE_PARTIAL_REFUND',
          expect.any(String),
          expect.objectContaining({
            paymentId: PAYMENT_ID,
            transactionId: TRANSACTION_ID,
          }),
        );
      });

      it('alerts when the refund cannot be recorded', async () => {
        refunds.record.mockRejectedValue(
          new ConflictException(
            'A translation package is refunded in full only',
          ),
        );

        await expect(
          notify({ notificationType: 'REFUND' }),
        ).resolves.toBeUndefined();
        expect(alert).toHaveBeenCalledWith(
          'APPLE_REFUND_NOT_RECORDED',
          expect.stringContaining('refunded in full only'),
          expect.objectContaining({ paymentId: PAYMENT_ID }),
        );
      });

      it('fails when the payment changed meanwhile, so Apple sends it again', async () => {
        const changed = new PaymentChangedMeanwhileError();
        refunds.record.mockRejectedValue(changed);

        await expect(notify({ notificationType: 'REFUND' })).rejects.toBe(
          changed,
        );
        expect(alert).not.toHaveBeenCalled();
      });
    });

    describe('a reversed refund', () => {
      beforeEach(() => {
        repository.findByProviderTransaction.mockResolvedValue(
          completedPayment,
        );
      });

      it('reverses the latest refund of the payment', async () => {
        await expect(
          notify({ notificationType: 'REFUND_REVERSED' }),
        ).resolves.toBeUndefined();

        expect(refunds.reverseLatest).toHaveBeenCalledWith(
          PAYMENT_ID,
          expect.any(Date),
        );
      });

      it('changes nothing when no refund is in force', async () => {
        refunds.reverseLatest.mockResolvedValue(null);

        await expect(
          notify({ notificationType: 'REFUND_REVERSED' }),
        ).resolves.toBeUndefined();
        expect(alert).not.toHaveBeenCalled();
      });

      it('alerts when the reversal cannot be recorded', async () => {
        refunds.reverseLatest.mockRejectedValue(
          new ConflictException('cannot be recorded'),
        );

        await expect(
          notify({ notificationType: 'REFUND_REVERSED' }),
        ).resolves.toBeUndefined();
        expect(alert).toHaveBeenCalledWith(
          'APPLE_REFUND_REVERSAL_NOT_RECORDED',
          expect.stringContaining('cannot be recorded'),
          expect.objectContaining({ paymentId: PAYMENT_ID }),
        );
      });

      it('reports a reversal for a transaction no payment carries', async () => {
        repository.findByProviderTransaction.mockResolvedValue(null);

        await notify({ notificationType: 'REFUND_REVERSED' });

        expect(refunds.reverseLatest).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('APPLE_REFUND_UNMATCHED'),
        );
      });
    });
  });
});
