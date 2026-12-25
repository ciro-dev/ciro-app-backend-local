import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { AuthSessionsRepository } from './auth-sessions.repository';
import { DeviceTokensRepository } from '../notifications/device-tokens.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';
import { SMS_SENDER } from '../../common/sms/sms-sender.port';
import { SmsLimits } from '../../common/sms/sms-limits.service';
import { ChatRoom } from '../chat/schemas/chat-room.schema';

const OLD = '+966500000001';
const NEW = '+966500000002';
const KEY = `phone-change-otp:u1:${NEW}`;

const userDoc = (phoneNumber: string) => ({
  _id: { toString: () => 'u1' },
  name: 'Alice',
  phoneNumber,
  toObject: () => ({ _id: 'u1', name: 'Alice', phoneNumber, password: 'x' }),
});

describe('AuthService phone-number change', () => {
  let service: AuthService;
  let users: Record<string, jest.Mock>;
  let redis: Record<string, jest.Mock>;
  let sms: { send: jest.Mock };
  let sessions: Record<string, jest.Mock>;
  let tokens: Record<string, jest.Mock>;
  let ws: { disconnectSession: jest.Mock };
  let chatRooms: { updateMany: jest.Mock };

  const phone = { userId: 'u1', sessionId: 's1', deviceType: 'phone' as const };

  beforeEach(async () => {
    users = {
      findById: jest.fn().mockResolvedValue(userDoc(OLD)),
      findByPhoneNumber: jest.fn().mockResolvedValue(null),
      changePhoneNumber: jest.fn().mockResolvedValue(userDoc(NEW)),
      updateRefreshToken: jest.fn().mockResolvedValue(undefined),
    };
    redis = {
      set: jest.fn(),
      get: jest.fn().mockResolvedValue('123456'),
      del: jest.fn(),
    };
    sms = { send: jest.fn().mockResolvedValue(undefined) };
    sessions = {
      revokeOtherPhoneSessions: jest.fn().mockResolvedValue(['s2', 's3']),
      replacePhoneRefreshHash: jest.fn().mockResolvedValue(true),
      create: jest.fn().mockResolvedValue({}),
    };
    tokens = {
      getTokens: jest.fn().mockResolvedValue([
        { token: 'this-phone', platform: 'apns' },
        { token: 'this-phone-calls', platform: 'apns-voip' },
        { token: 'other-phone', platform: 'apns' },
        { token: 'other-phone-calls', platform: 'apns-voip' },
        { token: 'watch', platform: 'apns-watch' },
      ]),
      deleteTokenForUser: jest.fn().mockResolvedValue(undefined),
    };
    ws = { disconnectSession: jest.fn() };
    chatRooms = {
      updateMany: jest
        .fn()
        .mockReturnValue({ exec: jest.fn().mockResolvedValue({}) }),
    };

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: users },
        {
          provide: JwtService,
          useValue: { signAsync: jest.fn().mockResolvedValue('signed') },
        },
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
        { provide: getModelToken(ChatRoom.name), useValue: chatRooms },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  describe('sendPhoneChangeOtp', () => {
    it('stores the code under its own key and texts the new number', async () => {
      await expect(service.sendPhoneChangeOtp(phone, NEW)).resolves.toEqual({
        message: 'OTP sent successfully',
      });
      expect(redis.set).toHaveBeenCalledWith(KEY, '123456', 'EX', 180);
      expect(redis.set).not.toHaveBeenCalledWith(
        NEW,
        expect.anything(),
        'EX',
        expect.anything(),
      );
      expect(sms.send).toHaveBeenCalledWith(NEW, expect.any(String));
    });

    it('rejects the current number with 400', async () => {
      await expect(
        service.sendPhoneChangeOtp(phone, OLD),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(sms.send).not.toHaveBeenCalled();
    });

    it('rejects a number another account has with 409', async () => {
      users.findByPhoneNumber.mockResolvedValue(userDoc(NEW));
      await expect(
        service.sendPhoneChangeOtp(phone, NEW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(sms.send).not.toHaveBeenCalled();
    });

    it('rejects a watch with 400', async () => {
      await expect(
        service.sendPhoneChangeOtp(
          { userId: 'u1', sessionId: 'w1', deviceType: 'watch' },
          NEW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s when the account is gone', async () => {
      users.findById.mockResolvedValue(null);
      await expect(
        service.sendPhoneChangeOtp(phone, NEW),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('verifyPhoneChange', () => {
    it('rejects a wrong code with 400 and changes nothing', async () => {
      await expect(
        service.verifyPhoneChange(phone, NEW, '000000'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(users.changePhoneNumber).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('reads the code from the phone-change key only', async () => {
      await service.verifyPhoneChange(phone, NEW, '123456');
      expect(redis.get).toHaveBeenCalledWith(KEY);
      expect(redis.del).toHaveBeenCalledWith(KEY);
    });

    it('changes the number, moves admin rights and logs out the other phones', async () => {
      await service.verifyPhoneChange(phone, NEW, '123456', 'this-phone');

      expect(users.changePhoneNumber).toHaveBeenCalledWith('u1', NEW);
      expect(chatRooms.updateMany).toHaveBeenCalledWith(
        { admins: OLD },
        { $set: { 'admins.$[old]': NEW } },
        { arrayFilters: [{ old: OLD }] },
      );
      expect(sessions.revokeOtherPhoneSessions).toHaveBeenCalledWith(
        'u1',
        's1',
        'phone_changed',
      );
      expect(ws.disconnectSession).toHaveBeenCalledWith('s2', 'phone_changed');
      expect(ws.disconnectSession).toHaveBeenCalledWith('s3', 'phone_changed');
      expect(ws.disconnectSession).not.toHaveBeenCalledWith(
        's1',
        expect.anything(),
      );
      expect(users.updateRefreshToken).toHaveBeenCalledWith('u1', null);
    });

    it('deletes the other phones’ push tokens, keeping this phone and the watch', async () => {
      await service.verifyPhoneChange(
        phone,
        NEW,
        '123456',
        'this-phone',
        'this-phone-calls',
      );

      expect(tokens.deleteTokenForUser.mock.calls).toEqual([
        ['u1', 'other-phone'],
        ['u1', 'other-phone-calls'],
      ]);
    });

    it('re-issues tokens inside this phone session, without a password', async () => {
      const result = await service.verifyPhoneChange(phone, NEW, '123456');

      expect(sessions.replacePhoneRefreshHash).toHaveBeenCalledWith(
        's1',
        'u1',
        expect.any(String),
        undefined,
      );
      expect(sessions.create).not.toHaveBeenCalled();
      expect(result).toEqual({
        accessToken: 'signed',
        refreshToken: 'signed',
        user: { _id: 'u1', name: 'Alice', phoneNumber: NEW },
      });
    });

    it('opens a new phone session for a token without one', async () => {
      await service.verifyPhoneChange({ userId: 'u1' }, NEW, '123456');

      expect(sessions.revokeOtherPhoneSessions).toHaveBeenCalledWith(
        'u1',
        undefined,
        'phone_changed',
      );
      expect(sessions.replacePhoneRefreshHash).not.toHaveBeenCalled();
      expect(sessions.create).toHaveBeenCalledWith(
        'u1',
        expect.any(String),
        expect.anything(),
        'phone',
        undefined,
      );
    });

    it('still succeeds when moving admin rights fails', async () => {
      chatRooms.updateMany.mockReturnValue({
        exec: jest.fn().mockRejectedValue(new Error('db down')),
      });

      await expect(
        service.verifyPhoneChange(phone, NEW, '123456'),
      ).resolves.toHaveProperty('accessToken');
    });

    it('passes on a 409 when the number was taken after the code was sent', async () => {
      users.changePhoneNumber.mockRejectedValue(
        new ConflictException('Phone number is already in use'),
      );

      await expect(
        service.verifyPhoneChange(phone, NEW, '123456'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(sessions.revokeOtherPhoneSessions).not.toHaveBeenCalled();
    });
  });
});
