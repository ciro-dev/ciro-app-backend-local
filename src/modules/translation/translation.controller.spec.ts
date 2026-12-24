import { Test, TestingModule } from '@nestjs/testing';
import { TranslationController } from './translation.controller';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { TranslationUsageRepository } from './repositories/translation-usage.repository';
import { TranslationCreditsService } from './services/translation-credits.service';
import { TRANSLATION_CONFIG } from './translation.config';

describe('TranslationController', () => {
  let controller: TranslationController;
  let getBalance: jest.Mock;
  let remainingSeconds: jest.Mock;
  let findActiveSessions: jest.Mock;

  const req = { user: { userId: 'listener-1' } };

  beforeEach(async () => {
    getBalance = jest.fn();
    remainingSeconds = jest.fn().mockResolvedValue(0);
    findActiveSessions = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TranslationController],
      providers: [
        { provide: SubscriptionsService, useValue: { getBalance } },
        {
          provide: TranslationCreditsService,
          useValue: { remainingSeconds },
        },
        {
          provide: TranslationUsageRepository,
          useValue: { findActiveSessions },
        },
        { provide: TRANSLATION_CONFIG, useValue: { lowBalanceSeconds: 30 } },
      ],
    }).compile();

    controller = module.get(TranslationController);
  });

  describe('getBalance', () => {
    it('projects seconds + floor minutes and the low-balance threshold, with no sensitive fields', async () => {
      getBalance.mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 200,
        status: 'active',
      });
      // A running call used the other 75.
      remainingSeconds.mockResolvedValue(125);

      const result = await controller.getBalance(req);

      expect(getBalance).toHaveBeenCalledWith('listener-1', 'translation');
      expect(remainingSeconds).toHaveBeenCalledWith('listener-1');
      expect(result).toEqual({
        remainingSeconds: 125,
        remainingMinutes: 2,
        tier: 'FREE',
        status: 'ACTIVE',
        lowBalanceThresholdSeconds: 30,
      });
      expect(result).not.toHaveProperty('paymentCustomerId');
      expect(result).not.toHaveProperty('expiresAt');
    });

    it('floors zero balance to zero minutes', async () => {
      getBalance.mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 0,
        status: 'active',
      });

      const result = await controller.getBalance(req);

      expect(result.remainingSeconds).toBe(0);
      expect(result.remainingMinutes).toBe(0);
    });

    it('shows the status in capitals, as before, and never expiresAt', async () => {
      getBalance.mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 30,
        status: 'expired',
        expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      });

      const result = await controller.getBalance(req);

      expect(result).toMatchObject({ tier: 'FREE', status: 'EXPIRED' });
      expect(result).not.toHaveProperty('expiresAt');
    });
  });

  describe('getActiveSessions', () => {
    it('returns the shape from contracts/rest-endpoints.md', async () => {
      const startedAt = new Date('2026-06-15T10:00:00.000Z');
      findActiveSessions.mockResolvedValue([
        {
          roomId: 'room-1',
          speakerId: 'speaker-1',
          targetLanguage: 'en',
          startedAt,
          secondsConsumed: 42,
        },
      ]);

      const result = await controller.getActiveSessions(req);

      expect(findActiveSessions).toHaveBeenCalledWith('listener-1');
      expect(result).toEqual([
        {
          roomId: 'room-1',
          speakerId: 'speaker-1',
          targetLanguage: 'en',
          startedAt,
          secondsConsumed: 42,
        },
      ]);
    });

    it('returns an empty array when there are no active sessions', async () => {
      findActiveSessions.mockResolvedValue([]);

      const result = await controller.getActiveSessions(req);

      expect(result).toEqual([]);
    });
  });
});
