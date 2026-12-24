import { Types } from 'mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { CiroFuelTransactionsRepository } from './ciro-fuel-transactions.repository';
import { CiroFuelPaymentsService } from './ciro-fuel-payments.service';
import {
  CiroFuelPaymentWalletService,
  FuelPaymentRejectedException,
  InsufficientFuelWalletBalanceException,
} from './ciro-fuel-payment-wallet.service';
import { CIRO_FUEL_TRANSFER_PROVIDER } from './payment-transfer.provider';
import { FuelNotificationsService } from './fuel-notifications.service';
import {
  CIRO_FUEL_PAYMENT_CONFIG,
  DEFAULT_PAYMENT_CONFIG,
} from './ciro-fuel-payment.constants';
import { PaymentFailureReason } from './enum/payment-failure-reason.enum';

describe('CiroFuelPaymentsService', () => {
  let service: CiroFuelPaymentsService;
  const transactionId = 'c0a80123-4567-489a-9abc-123456789012';
  const ownerId = '507f1f77bcf86cd799439011';
  const stationId = '507f1f77bcf86cd799439022';
  const attempt = 2;
  const transaction = {
    _id: transactionId,
    amountPaid: 12.34,
    amountHalalas: 1234,
    owner: new Types.ObjectId(ownerId),
    station: new Types.ObjectId(stationId),
    paymentAttempt: attempt,
  };
  const repository = {
    claimForPayment: jest.fn(),
    markTransferSucceeded: jest.fn(),
    markPaymentCompleted: jest.fn(),
    markPaymentFailed: jest.fn(),
    returnPaymentToPending: jest.fn(),
  };
  const paymentWallet = {
    reservePayment: jest.fn(),
    settlePayment: jest.fn(),
    releasePayment: jest.fn(),
    releaseActiveHold: jest.fn(),
  };
  const transferProvider = { available: true, transfer: jest.fn() };
  const notifications = {
    paymentCompleted: jest.fn(),
    paymentFailed: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    repository.claimForPayment.mockResolvedValue(transaction);
    repository.markTransferSucceeded.mockResolvedValue(transaction);
    repository.markPaymentCompleted.mockResolvedValue(transaction);
    repository.markPaymentFailed.mockResolvedValue(transaction);
    repository.returnPaymentToPending.mockResolvedValue(transaction);
    notifications.paymentCompleted.mockResolvedValue(undefined);
    notifications.paymentFailed.mockResolvedValue(undefined);
    paymentWallet.reservePayment.mockResolvedValue({ attempt: 1 });
    paymentWallet.settlePayment.mockResolvedValue(undefined);
    paymentWallet.releasePayment.mockResolvedValue(undefined);
    paymentWallet.releaseActiveHold.mockResolvedValue(true);
    transferProvider.available = true;
    transferProvider.transfer.mockResolvedValue({
      providerReference: `mock-${transactionId}`,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CiroFuelPaymentsService,
        {
          provide: CiroFuelTransactionsRepository,
          useValue: repository,
        },
        { provide: CiroFuelPaymentWalletService, useValue: paymentWallet },
        { provide: FuelNotificationsService, useValue: notifications },
        {
          provide: CIRO_FUEL_TRANSFER_PROVIDER,
          useValue: transferProvider,
        },
        {
          provide: CIRO_FUEL_PAYMENT_CONFIG,
          useValue: DEFAULT_PAYMENT_CONFIG,
        },
      ],
    }).compile();

    service = module.get<CiroFuelPaymentsService>(CiroFuelPaymentsService);
  });

  it('reserves, transfers, settles, then completes the claimed transaction', async () => {
    await service.processPendingTransaction(transactionId);

    expect(repository.claimForPayment).toHaveBeenCalledWith(
      transactionId,
      expect.any(Date),
    );
    expect(paymentWallet.reservePayment).toHaveBeenCalledWith(
      ownerId,
      transactionId,
      1234,
      attempt,
    );
    expect(transferProvider.transfer).toHaveBeenCalledWith({
      ownerId,
      stationId,
      amountMinor: 1234,
      currency: 'SAR',
      idempotencyKey: transactionId,
    });
    expect(repository.markTransferSucceeded).toHaveBeenCalledWith(
      transactionId,
      attempt,
      `mock-${transactionId}`,
    );
    // Settles the hold's own attempt, which can be older than the claim.
    expect(paymentWallet.settlePayment).toHaveBeenCalledWith(
      ownerId,
      transactionId,
      1234,
      1,
    );
    expect(repository.markPaymentCompleted).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
    expect(notifications.paymentCompleted).toHaveBeenCalledWith(transaction);
    expect(notifications.paymentFailed).not.toHaveBeenCalled();
  });

  it('does nothing when the transaction cannot be claimed', async () => {
    repository.claimForPayment.mockResolvedValue(null);

    await service.processPendingTransaction(transactionId);

    expect(paymentWallet.reservePayment).not.toHaveBeenCalled();
    expect(transferProvider.transfer).not.toHaveBeenCalled();
  });

  it.each([0, -5, 12.5, Number.NaN])(
    'fails with INVALID_AMOUNT when amountHalalas is %p',
    async (amountHalalas) => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        amountHalalas,
      });

      await service.processPendingTransaction(transactionId);

      expect(repository.markPaymentFailed).toHaveBeenCalledWith(
        transactionId,
        attempt,
        PaymentFailureReason.INVALID_AMOUNT,
      );
      expect(paymentWallet.reservePayment).not.toHaveBeenCalled();
    },
  );

  it('fails with INSUFFICIENT_BALANCE without transferring', async () => {
    paymentWallet.reservePayment.mockRejectedValue(
      new InsufficientFuelWalletBalanceException(),
    );

    await expect(
      service.processPendingTransaction(transactionId),
    ).resolves.toBeUndefined();

    expect(repository.markPaymentFailed).toHaveBeenCalledWith(
      transactionId,
      attempt,
      PaymentFailureReason.INSUFFICIENT_BALANCE,
    );
    expect(repository.returnPaymentToPending).not.toHaveBeenCalled();
    expect(transferProvider.transfer).not.toHaveBeenCalled();
    expect(notifications.paymentFailed).toHaveBeenCalledWith(transaction);
    expect(notifications.paymentCompleted).not.toHaveBeenCalled();
  });

  it('does not push when a retry is queued after a transfer failure', async () => {
    transferProvider.transfer.mockRejectedValue(new Error('boom'));
    await expect(
      service.processPendingTransaction(transactionId),
    ).rejects.toThrow('boom');
    expect(notifications.paymentFailed).not.toHaveBeenCalled();
    expect(notifications.paymentCompleted).not.toHaveBeenCalled();
  });

  it('fails with the reason of any other ledger rejection', async () => {
    paymentWallet.reservePayment.mockRejectedValue(
      new FuelPaymentRejectedException(
        PaymentFailureReason.WALLET_FROZEN,
        'Wallet is frozen',
      ),
    );

    await service.processPendingTransaction(transactionId);

    expect(repository.markPaymentFailed).toHaveBeenCalledWith(
      transactionId,
      attempt,
      PaymentFailureReason.WALLET_FROZEN,
    );
  });

  it('returns to pending and rethrows an unexpected reserve error', async () => {
    const error = new Error('Mongo down');
    paymentWallet.reservePayment.mockRejectedValue(error);

    await expect(service.processPendingTransaction(transactionId)).rejects.toBe(
      error,
    );

    expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
    expect(repository.markPaymentFailed).not.toHaveBeenCalled();
  });

  it('releases the hold and returns to pending after a transfer failure', async () => {
    const transferError = new Error('Mock transfer failed');
    transferProvider.transfer.mockRejectedValue(transferError);

    await expect(service.processPendingTransaction(transactionId)).rejects.toBe(
      transferError,
    );

    expect(paymentWallet.releasePayment).toHaveBeenCalledWith(
      ownerId,
      transactionId,
      1234,
      1,
    );
    expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
    expect(paymentWallet.settlePayment).not.toHaveBeenCalled();
  });

  it('still returns to pending when the release itself fails', async () => {
    transferProvider.transfer.mockRejectedValue(new Error('transfer'));
    const releaseError = new Error('release');
    paymentWallet.releasePayment.mockRejectedValue(releaseError);

    await expect(service.processPendingTransaction(transactionId)).rejects.toBe(
      releaseError,
    );

    expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
  });

  it('keeps the hold when the claim is lost after the transfer', async () => {
    repository.markTransferSucceeded.mockResolvedValue(null);

    await expect(
      service.processPendingTransaction(transactionId),
    ).rejects.toThrow(
      'Lost the payment claim while recording transfer success',
    );

    expect(paymentWallet.releasePayment).not.toHaveBeenCalled();
    expect(paymentWallet.settlePayment).not.toHaveBeenCalled();
  });

  it('does not repeat a transfer after its success was recorded', async () => {
    repository.claimForPayment.mockResolvedValue({
      ...transaction,
      transferSucceededAt: new Date(),
    });

    await service.processPendingTransaction(transactionId);

    expect(transferProvider.transfer).not.toHaveBeenCalled();
    expect(paymentWallet.settlePayment).toHaveBeenCalledWith(
      ownerId,
      transactionId,
      1234,
      1,
    );
    expect(repository.markPaymentCompleted).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
  });

  it('returns to pending when settlement fails', async () => {
    const error = new Error('settle');
    paymentWallet.settlePayment.mockRejectedValue(error);

    await expect(service.processPendingTransaction(transactionId)).rejects.toBe(
      error,
    );

    expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
    expect(repository.markPaymentCompleted).not.toHaveBeenCalled();
  });

  it('returns to pending when the completion loses the claim', async () => {
    repository.markPaymentCompleted.mockResolvedValue(null);

    await expect(
      service.processPendingTransaction(transactionId),
    ).rejects.toThrow(
      'Lost the payment claim while recording payment completion',
    );

    expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
      transactionId,
      attempt,
    );
  });

  describe('attempt cap', () => {
    const overCap = DEFAULT_PAYMENT_CONFIG.maxPaymentAttempts + 1;

    it('releases any hold and fails with MAX_ATTEMPTS', async () => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        paymentAttempt: overCap,
      });

      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.releaseActiveHold).toHaveBeenCalledWith(
        ownerId,
        transactionId,
        1234,
        overCap,
      );
      expect(repository.markPaymentFailed).toHaveBeenCalledWith(
        transactionId,
        overCap,
        PaymentFailureReason.MAX_ATTEMPTS,
      );
      expect(paymentWallet.reservePayment).not.toHaveBeenCalled();
      expect(transferProvider.transfer).not.toHaveBeenCalled();
    });

    it('returns to pending, not failed, when the release fails', async () => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        paymentAttempt: overCap,
      });
      const error = new Error('release');
      paymentWallet.releaseActiveHold.mockRejectedValue(error);

      await expect(
        service.processPendingTransaction(transactionId),
      ).rejects.toBe(error);

      expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
        transactionId,
        overCap,
      );
      expect(repository.markPaymentFailed).not.toHaveBeenCalled();
    });

    it('still settles once the station was paid', async () => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        paymentAttempt: overCap,
        transferSucceededAt: new Date(),
      });

      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.releaseActiveHold).not.toHaveBeenCalled();
      expect(repository.markPaymentFailed).not.toHaveBeenCalled();
      expect(paymentWallet.settlePayment).toHaveBeenCalled();
      expect(repository.markPaymentCompleted).toHaveBeenCalledWith(
        transactionId,
        overCap,
      );
    });
  });

  describe('when no provider can pay the station (production with the mock)', () => {
    beforeEach(() => {
      transferProvider.available = false;
    });

    it('fails with TRANSFER_UNAVAILABLE and never charges the wallet', async () => {
      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.reservePayment).not.toHaveBeenCalled();
      expect(paymentWallet.settlePayment).not.toHaveBeenCalled();
      expect(transferProvider.transfer).not.toHaveBeenCalled();
      expect(repository.markPaymentFailed).toHaveBeenCalledWith(
        transactionId,
        attempt,
        PaymentFailureReason.TRANSFER_UNAVAILABLE,
      );
      expect(notifications.paymentFailed).toHaveBeenCalledWith(transaction);
      expect(repository.markPaymentCompleted).not.toHaveBeenCalled();
    });

    it('releases a hold left by an attempt made before the check', async () => {
      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.releaseActiveHold).toHaveBeenCalledWith(
        ownerId,
        transactionId,
        1234,
        attempt,
      );
    });

    it('refuses even after a recorded transfer success, which moved no money', async () => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        transferSucceededAt: new Date(),
      });

      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.releaseActiveHold).toHaveBeenCalled();
      expect(paymentWallet.settlePayment).not.toHaveBeenCalled();
      expect(repository.markPaymentFailed).toHaveBeenCalledWith(
        transactionId,
        attempt,
        PaymentFailureReason.TRANSFER_UNAVAILABLE,
      );
    });

    it('returns to pending, not failed, when the release fails', async () => {
      const error = new Error('release');
      paymentWallet.releaseActiveHold.mockRejectedValue(error);

      await expect(
        service.processPendingTransaction(transactionId),
      ).rejects.toBe(error);

      expect(repository.returnPaymentToPending).toHaveBeenCalledWith(
        transactionId,
        attempt,
      );
      expect(repository.markPaymentFailed).not.toHaveBeenCalled();
      expect(paymentWallet.reservePayment).not.toHaveBeenCalled();
    });

    it('still fails an invalid amount as INVALID_AMOUNT, without a release', async () => {
      repository.claimForPayment.mockResolvedValue({
        ...transaction,
        amountHalalas: 0,
      });

      await service.processPendingTransaction(transactionId);

      expect(paymentWallet.releaseActiveHold).not.toHaveBeenCalled();
      expect(repository.markPaymentFailed).toHaveBeenCalledWith(
        transactionId,
        attempt,
        PaymentFailureReason.INVALID_AMOUNT,
      );
    });
  });
});
