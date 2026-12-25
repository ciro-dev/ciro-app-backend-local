import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  BadRequestException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { AuthService, loginOtpKey } from './auth.service';
import { UsersService } from '../users/users.service';
import { AuthSessionsRepository } from './auth-sessions.repository';
import { DeviceTokensRepository } from '../notifications/device-tokens.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';
import { SMS_SENDER } from '../../common/sms/sms-sender.port';
import { SmsLimits } from '../../common/sms/sms-limits.service';

const NUMBER = '+966500000001';
const KEY = 'account-deletion-otp:u1';
const ATTEMPTS = 'otp-attempts:account-deletion:u1';

describe('AuthService account deletion', () => {
  let service: AuthService;
  let users: { findById: jest.Mock };
  let stored: Map<string, string | number>;
  let redis: Record<string, jest.Mock>;
  let sms: { send: jest.Mock };
  let sessions: Record<string, jest.Mock>;
  let tokens: Record<string, jest.Mock>;
  let ws: { disconnectSession: jest.Mock; disconnectUser: jest.Mock };

  const phone = { userId: 'u1', sessionId: 's1', deviceType: 'phone' as const };
  const watch = { userId: 'u1', sessionId: 'w1', deviceType: 'watch' as const };

  beforeEach(async () => {
    users = {
      findById: jest.fn().mockResolvedValue({ phoneNumber: NUMBER }),
    };
    stored = new Map();
    redis = {
      set: jest.fn((key: string, value: string) => {
        stored.set(key, value);
        return Promise.resolve('OK');
      }),
      get: jest.fn((key: string) => Promise.resolve(stored.get(key) ?? null)),
      del: jest.fn((key: string) =>
        Promise.resolve(stored.delete(key) ? 1 : 0),
      ),
      // Only countOtpAttempt uses MULTI: SET NX, then INCRBY.
      multi: jest.fn(() => ({
        set: () => ({
          incrby: (key: string) => ({
            exec: () => {
              const count = Number(stored.get(key) ?? 0) + 1;
              stored.set(key, count);
              return Promise.resolve([
                [null, 'OK'],
                [null, count],
              ]);
            },
          }),
        }),
      })),
    };
    sms = { send: jest.fn().mockResolvedValue(undefined) };
    sessions = {
      revokeOtherPhoneSessions: jest.fn().mockResolvedValue(['s1', 's2']),
      revokeActiveForUser: jest.fn().mockResolvedValue(['w1']),
    };
    tokens = {
      deleteByUserAndPlatform: jest.fn().mockResolvedValue(undefined),
      deleteAllTokensForUser: jest.fn().mockResolvedValue(undefined),
    };
    ws = { disconnectSession: jest.fn(), disconnectUser: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: users },
        { provide: JwtService, useValue: {} },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: redis },
        { provide: SMS_SENDER, useValue: sms },
        {
          provide: SmsLimits,
          useValue: { reserve: () => Promise.resolve(jest.fn()) },
        },
        { provide: AuthSessionsRepository, useValue: sessions },
        { provide: DeviceTokensRepository, useValue: tokens },
        { provide: WsSessionsService, useValue: ws },
      ],
    }).compile();
    service = module.get(AuthService);
  });

  describe('sendAccountDeletionOtp', () => {
    it("texts the account's own number, with the code under its own key", async () => {
      await service.sendAccountDeletionOtp(phone);

      expect(sms.send).toHaveBeenCalledWith(NUMBER, expect.any(String));
      expect([...stored.keys()]).toEqual([KEY]);
    });

    it('refuses a watch with 400, and a missing account with 404', async () => {
      await expect(
        service.sendAccountDeletionOtp(watch),
      ).rejects.toBeInstanceOf(BadRequestException);
      users.findById.mockResolvedValue(null);
      await expect(
        service.sendAccountDeletionOtp(phone),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(sms.send).not.toHaveBeenCalled();
    });
  });

  describe('useAccountDeletionOtp', () => {
    it('accepts the right code once', async () => {
      await service.sendAccountDeletionOtp(phone);

      await expect(
        service.useAccountDeletionOtp(phone, '123456'),
      ).resolves.toBeUndefined();
      expect(stored.size).toBe(0);
      await expect(
        service.useAccountDeletionOtp(phone, '123456'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses the second of two requests that read the same code', async () => {
      await service.sendAccountDeletionOtp(phone);
      redis.del.mockResolvedValueOnce(0);

      await expect(
        service.useAccountDeletionOtp(phone, '123456'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not accept a login code of the same number', async () => {
      const loginKey = loginOtpKey(NUMBER);
      stored.set(loginKey, '123456');

      await expect(
        service.useAccountDeletionOtp(phone, '123456'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(stored.get(loginKey)).toBe('123456');
    });

    it('answers 429 after 5 tries, also for the right code, and a new code does not reset the count', async () => {
      await service.sendAccountDeletionOtp(phone);
      for (let i = 0; i < 5; i++) {
        await expect(
          service.useAccountDeletionOtp(phone, '000000'),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      await service.sendAccountDeletionOtp(phone);

      const error = await service
        .useAccountDeletionOtp(phone, '123456')
        .catch((e: unknown) => e);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(stored.get(ATTEMPTS)).toBe(6);
    });

    it('refuses a watch', async () => {
      stored.set(KEY, '123456');
      await expect(
        service.useAccountDeletionOtp(watch, '123456'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(stored.has(KEY)).toBe(true);
    });
  });

  it('endAllAccess ends every session and socket, and deletes every push token', async () => {
    await service.endAllAccess('u1');

    // No session is kept, not even the one that asked.
    expect(sessions.revokeOtherPhoneSessions).toHaveBeenCalledWith(
      'u1',
      undefined,
      'account_deleted',
    );
    expect(sessions.revokeActiveForUser).toHaveBeenCalledWith(
      'u1',
      'account_deleted',
    );
    expect(ws.disconnectSession.mock.calls).toEqual([
      ['s1', 'account_deleted'],
      ['s2', 'account_deleted'],
      ['w1', 'account_deleted'],
    ]);
    expect(ws.disconnectUser).toHaveBeenCalledWith('u1', 'account_deleted');
    expect(tokens.deleteAllTokensForUser).toHaveBeenCalledWith('u1');
  });
});
