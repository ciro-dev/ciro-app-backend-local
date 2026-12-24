import { Logger } from '@nestjs/common';
import { OpsAlertService } from '../../common/ops-alert/ops-alert.service';
import { PaymentStatus } from './enums/payment-status.enum';
import { PaymentProviderSelector } from './payment-provider';
import { DEFAULT_PAYMENTS_CONFIG, recheckDelayMs } from './payments.config';
import { PaymentsRepository } from './payments.repository';
import { PaymentsService } from './payments.service';
import { PaymentsSweepService } from './payments-sweep.service';
import type { PaymentDocument } from './schemas/payment.schema';

const MINUTE = 60_000;
const now = new Date('2026-12-24T12:00:00.000Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE);

function payment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: id,
    orderId: `order-${id}`,
    purpose: 'wallet_top_up',
    provider: 'edfapay',
    amountHalalas: 1250,
    status: PaymentStatus.PENDING,
    payerEmail: 'user@example.test',
    createdAt: ago(90),
    ...overrides,
  } as unknown as PaymentDocument;
}

describe('PaymentsSweepService', () => {
  let repository: {
    findDue: jest.Mock;
    scheduleNextCheck: jest.Mock;
    clearNextCheck: jest.Mock;
    findStuck: jest.Mock;
    markStuckAlerted: jest.Mock;
    findExpirable: jest.Mock;
    expire: jest.Mock;
  };
  let payments: { retrySettlement: jest.Mock; applyStatusCheck: jest.Mock };
  let edfaPay: { name: string; checkStatus: jest.Mock };
  let providers: { byName: jest.Mock; quietProviderNames: jest.Mock };
  let alerts: { alert: jest.Mock };
  let sweeper: PaymentsSweepService;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    repository = {
      findDue: jest.fn().mockResolvedValue([]),
      scheduleNextCheck: jest.fn().mockResolvedValue(true),
      clearNextCheck: jest.fn().mockResolvedValue(undefined),
      findStuck: jest.fn().mockResolvedValue([]),
      markStuckAlerted: jest.fn().mockResolvedValue(true),
      findExpirable: jest.fn().mockResolvedValue([]),
      expire: jest.fn().mockResolvedValue(true),
    };
    payments = {
      retrySettlement: jest.fn().mockResolvedValue(undefined),
      applyStatusCheck: jest.fn().mockResolvedValue(undefined),
    };
    edfaPay = {
      name: 'edfapay',
      checkStatus: jest.fn().mockResolvedValue({ outcome: 'not_found' }),
    };
    providers = {
      byName: jest.fn((name: string) =>
        name === 'edfapay' ? edfaPay : undefined,
      ),
      quietProviderNames: jest.fn().mockReturnValue(['apple']),
    };
    alerts = { alert: jest.fn().mockResolvedValue(undefined) };
    sweeper = new PaymentsSweepService(
      repository as unknown as PaymentsRepository,
      payments as unknown as PaymentsService,
      providers as unknown as PaymentProviderSelector,
      alerts as unknown as OpsAlertService,
      DEFAULT_PAYMENTS_CONFIG,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('status checks', () => {
    it('looks at payments due now, and at open ones past the first-check delay', async () => {
      await sweeper.sweep(now);

      expect(repository.findDue).toHaveBeenCalledWith(now, ago(10), 100);
    });

    it('asks the provider about a payment with no result, and acts on its answer', async () => {
      const open = payment('p1');
      const answer = {
        outcome: 'paid',
        providerStatus: 'settled',
        providerTransactionId: 'gateway-1',
        amountHalalas: 1250,
        currency: 'SAR',
      };
      repository.findDue.mockResolvedValue([open]);
      edfaPay.checkStatus.mockResolvedValue(answer);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({
        checked: 1,
        failedChecks: 0,
      });
      expect(providers.byName).toHaveBeenCalledWith('edfapay');
      expect(edfaPay.checkStatus).toHaveBeenCalledWith(open);
      expect(payments.applyStatusCheck).toHaveBeenCalledWith(open, answer);
      expect(payments.retrySettlement).not.toHaveBeenCalled();
    });

    it('credits again a payment the provider already reported paid, without asking again', async () => {
      const paid = payment('p1', { paidAt: ago(30), creditAttempts: 2 });
      repository.findDue.mockResolvedValue([paid]);

      await sweeper.sweep(now);

      expect(payments.retrySettlement).toHaveBeenCalledWith(paid);
      expect(edfaPay.checkStatus).not.toHaveBeenCalled();
    });

    it('asks about a failed payment that a new callback made due', async () => {
      const failed = payment('p1', { status: PaymentStatus.FAILED });
      repository.findDue.mockResolvedValue([failed]);

      await sweeper.sweep(now);

      expect(edfaPay.checkStatus).toHaveBeenCalledWith(failed);
      expect(payments.applyStatusCheck).toHaveBeenCalledWith(failed, {
        outcome: 'not_found',
      });
      expect(payments.retrySettlement).not.toHaveBeenCalled();
    });

    it.each([
      ['a provider without a status request', 'mock'],
      ['a provider this server no longer has', 'retired'],
    ])('asks nothing of %s', async (_label, provider) => {
      providers.byName.mockReturnValue(
        provider === 'mock' ? { name: 'mock' } : undefined,
      );
      repository.findDue.mockResolvedValue([payment('p1', { provider })]);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({ checked: 1 });
      expect(payments.applyStatusCheck).not.toHaveBeenCalled();
    });

    it('checks again later, each time after a longer wait', async () => {
      repository.findDue.mockResolvedValue([
        payment('first'),
        payment('third', { statusChecks: 2 }),
        payment('many', { statusChecks: 40 }),
      ]);

      await sweeper.sweep(now);

      const at = (ms: number) => new Date(now.getTime() + ms);
      expect(repository.scheduleNextCheck.mock.calls).toEqual([
        ['first', at(5 * MINUTE)],
        ['third', at(20 * MINUTE)],
        ['many', at(6 * 60 * MINUTE)],
      ]);
      expect(recheckDelayMs(1)).toBe(5 * MINUTE);
      expect(recheckDelayMs(2)).toBe(10 * MINUTE);
    });

    it('stops checking a payment that closed', async () => {
      repository.findDue.mockResolvedValue([payment('p1')]);
      repository.scheduleNextCheck.mockResolvedValue(false);

      await sweeper.sweep(now);

      expect(repository.clearNextCheck).toHaveBeenCalledWith('p1');
    });

    it('keeps going when one payment cannot be checked, and checks it again later', async () => {
      repository.findDue.mockResolvedValue([payment('bad'), payment('good')]);
      edfaPay.checkStatus
        .mockRejectedValueOnce(new Error('EdfaPay is down'))
        .mockResolvedValueOnce({ outcome: 'not_found' });

      await expect(sweeper.sweep(now)).resolves.toMatchObject({
        checked: 1,
        failedChecks: 1,
      });
      expect(payments.applyStatusCheck).toHaveBeenCalledTimes(1);
      expect(repository.scheduleNextCheck).toHaveBeenCalledTimes(2);
    });

    it('keeps going when crediting again fails', async () => {
      repository.findDue.mockResolvedValue([
        payment('p1', { paidAt: ago(30) }),
      ]);
      payments.retrySettlement.mockRejectedValue(new Error('ledger down'));

      await expect(sweeper.sweep(now)).resolves.toMatchObject({
        checked: 0,
        failedChecks: 1,
      });
      expect(repository.scheduleNextCheck).toHaveBeenCalledWith(
        'p1',
        expect.any(Date),
      );
    });

    it('keeps going when the next check cannot be saved', async () => {
      repository.findDue.mockResolvedValue([payment('p1'), payment('p2')]);
      repository.scheduleNextCheck.mockRejectedValue(new Error('db down'));

      await expect(sweeper.sweep(now)).resolves.toMatchObject({ checked: 2 });
    });
  });

  describe('stuck payments', () => {
    it('raises one grouped alert for payments open an hour, once each', async () => {
      const [a, b, c] = [payment('a'), payment('b'), payment('c')];
      repository.findStuck.mockResolvedValue([a, b, c]);
      repository.markStuckAlerted
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({ stuck: 2 });

      expect(repository.findStuck).toHaveBeenCalledWith(ago(60), 100, [
        'apple',
      ]);
      expect(repository.markStuckAlerted).toHaveBeenCalledWith('a', now);
      expect(alerts.alert).toHaveBeenCalledTimes(1);
      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_STUCK',
        '2 payment(s) still have no result 60 minutes after they started',
        {
          count: 2,
          payments: [
            expect.objectContaining({ paymentId: 'a', orderId: 'order-a' }),
            expect.objectContaining({ paymentId: 'c', orderId: 'order-c' }),
          ],
          notListed: 0,
        },
      );
    });

    it('says when the money arrived and why crediting failed, without the payer email', async () => {
      const paid = payment('a', {
        paidAt: ago(70),
        lastCreditError: 'Error: ledger down',
      });
      repository.findStuck.mockResolvedValue([paid]);

      await sweeper.sweep(now);

      const [, , details] = alerts.alert.mock.calls[0] as [
        string,
        string,
        { payments: Record<string, unknown>[] },
      ];
      expect(details.payments[0]).toEqual({
        paymentId: 'a',
        orderId: 'order-a',
        purpose: 'wallet_top_up',
        provider: 'edfapay',
        amountHalalas: 1250,
        status: PaymentStatus.PENDING,
        createdAt: ago(90),
        paidAt: ago(70),
        lastCreditError: 'Error: ledger down',
      });
      expect(JSON.stringify(details)).not.toContain('user@example.test');
    });

    it('lists 20 payments at most, and counts the rest', async () => {
      repository.findStuck.mockResolvedValue(
        Array.from({ length: 25 }, (_, i) => payment(`p${i}`)),
      );

      await sweeper.sweep(now);

      expect(alerts.alert).toHaveBeenCalledWith(
        'PAYMENT_STUCK',
        expect.any(String),
        expect.objectContaining({ count: 25, notListed: 5 }),
      );
      const [, , details] = alerts.alert.mock.calls[0] as [
        string,
        string,
        { payments: unknown[] },
      ];
      expect(details.payments).toHaveLength(20);
    });

    it('raises no alert when nothing new is stuck', async () => {
      repository.findStuck.mockResolvedValue([payment('a')]);
      repository.markStuckAlerted.mockResolvedValue(false);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({ stuck: 0 });
      expect(alerts.alert).not.toHaveBeenCalled();
    });
  });

  describe('abandoned payments', () => {
    it('fails payments with no word of money a day after they started', async () => {
      repository.findExpirable.mockResolvedValue([payment('a'), payment('b')]);
      repository.expire
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({ expired: 1 });

      expect(repository.findExpirable).toHaveBeenCalledWith(ago(24 * 60), 100, [
        'apple',
      ]);
      expect(repository.expire).toHaveBeenCalledWith(
        'a',
        'Expired: no result from the payment provider within 1440 minutes',
      );
    });

    it('fails an Apple purchase the user cancelled a day later, with no alert first', async () => {
      const cancelled = payment('apple-1', { provider: 'apple' });
      repository.findExpirable.mockResolvedValue([cancelled]);

      await expect(sweeper.sweep(now)).resolves.toMatchObject({
        stuck: 0,
        expired: 1,
      });

      // The queries leave out the quiet providers' unpaid payments from
      // the stuck alert, and let them expire without one.
      expect(repository.findStuck).toHaveBeenCalledWith(ago(60), 100, [
        'apple',
      ]);
      expect(repository.expire).toHaveBeenCalledWith(
        'apple-1',
        expect.stringContaining('Expired'),
      );
      expect(alerts.alert).not.toHaveBeenCalled();
    });
  });

  it('reports what one run did', async () => {
    repository.findDue.mockResolvedValue([payment('due')]);
    repository.findStuck.mockResolvedValue([payment('stuck')]);
    repository.findExpirable.mockResolvedValue([payment('old')]);

    await expect(sweeper.sweep(now)).resolves.toEqual({
      checked: 1,
      failedChecks: 0,
      stuck: 1,
      expired: 1,
    });
  });
});
