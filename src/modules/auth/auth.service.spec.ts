import { Test, TestingModule } from '@nestjs/testing';
import { SMS_SENDER } from '../../common/sms/sms-sender.port';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';

// Mock bcrypt
jest.mock('bcrypt');

type MultiChain = { set: jest.Mock; incr: jest.Mock; exec: jest.Mock };

describe('AuthService', () => {
  let authService: AuthService;
  let usersService: any;
  let jwtService: any;
  let configService: any;
  let redisClientMock: any;
  let smsSenderMock: { send: jest.Mock };
  // The login code attempt counter, as the MULTI stand-in below keeps it.
  let attemptCounts: Map<string, number>;
  let multiChains: MultiChain[];

  const mockUser = {
    _id: 'user123',
    name: 'John Doe',
    phoneNumber: '+1234567890',
    email: 'john@example.com',
    password: 'hashedPassword',
    isPhoneVerified: true,
    save: jest.fn().mockResolvedValue(true),
    toObject: jest.fn().mockReturnValue({
      _id: 'user123',
      name: 'John Doe',
      phoneNumber: '+1234567890',
      email: 'john@example.com',
    }),
  };

  beforeEach(async () => {
    usersService = {
      findByPhoneNumber: jest.fn(),
      findByEmail: jest.fn(),
      create: jest.fn(),
      updateRefreshToken: jest.fn(),
    };

    jwtService = {
      signAsync: jest.fn().mockResolvedValue('test-token'),
    };

    configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_ACCESS_EXPIRES_IN') return '15m';
        if (key === 'JWT_REFRESH_EXPIRES_IN') return '7d';
        return null;
      }),
    };

    attemptCounts = new Map();
    multiChains = [];
    redisClientMock = {
      set: jest.fn(),
      get: jest.fn(),
      del: jest.fn((...keys: string[]) => {
        keys.forEach((key) => attemptCounts.delete(key));
        return Promise.resolve(keys.length);
      }),
      // Stands in for MULTI: queues SET … NX and INCR, and runs them on
      // `attemptCounts` at exec(), so tries add up across calls as in Redis.
      multi: jest.fn(() => {
        const queued: Array<() => [null, unknown]> = [];
        const chain: MultiChain = {
          set: jest.fn((key: string, value: number, ...flags: unknown[]) => {
            queued.push(() => {
              if (flags.includes('NX') && attemptCounts.has(key)) {
                return [null, null];
              }
              attemptCounts.set(key, value);
              return [null, 'OK'];
            });
            return chain;
          }),
          incr: jest.fn((key: string) => {
            queued.push(() => {
              const count = (attemptCounts.get(key) ?? 0) + 1;
              attemptCounts.set(key, count);
              return [null, count];
            });
            return chain;
          }),
          exec: jest.fn(() => Promise.resolve(queued.map((run) => run()))),
        };
        multiChains.push(chain);
        return chain;
      }),
    };

    smsSenderMock = { send: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: usersService },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: configService },
        { provide: 'REDIS_CLIENT', useValue: redisClientMock },
        { provide: SMS_SENDER, useValue: smsSenderMock },
      ],
    }).compile();

    authService = module.get<AuthService>(AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('register', () => {
    const registerDto = {
      name: 'John Doe',
      phoneNumber: '+1234567890',
      email: 'john@example.com',
      password: 'password123',
    };

    it('should successfully register a new user and return tokens', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);

      const result = await authService.register(registerDto);

      expect(usersService.findByPhoneNumber).toHaveBeenCalledWith(
        registerDto.phoneNumber,
      );
      expect(usersService.create).toHaveBeenCalled();
      expect(jwtService.signAsync).toHaveBeenCalledTimes(2);
      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result.user).toEqual({
        _id: 'user123',
        name: 'John Doe',
        phoneNumber: '+1234567890',
        email: 'john@example.com',
      });
    });

    it('should throw ConflictException if the phone number already exists', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);

      await expect(authService.register(registerDto)).rejects.toThrow(
        ConflictException,
      );
      expect(usersService.create).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if the email already exists', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(mockUser as any);

      await expect(authService.register(registerDto)).rejects.toThrow(
        ConflictException,
      );
      expect(usersService.create).not.toHaveBeenCalled();
    });
  });

  describe('login', () => {
    const loginDto = {
      phoneNumber: '+1234567890',
      password: 'password123',
    };

    it('should successfully log in and return tokens with valid credentials', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await authService.login(loginDto);

      expect(usersService.findByPhoneNumber).toHaveBeenCalledWith(
        loginDto.phoneNumber,
      );
      expect(bcrypt.compare).toHaveBeenCalledWith(
        loginDto.password,
        mockUser.password,
      );
      expect(result).toHaveProperty('accessToken');
      expect(result.user.name).toBe(mockUser.name);
    });

    it('should throw UnauthorizedException if the user is not found', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(null);

      await expect(authService.login(loginDto)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException if the password does not match', async () => {
      usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(authService.login(loginDto)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException if user has no password', async () => {
      const userNoPass = { ...mockUser, password: null };
      usersService.findByPhoneNumber.mockResolvedValue(userNoPass as any);

      await expect(authService.login(loginDto)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('sendOtp', () => {
    it('should successfully send an OTP', async () => {
      redisClientMock.set.mockResolvedValue('OK');

      const result = await authService.sendOtp({ phoneNumber: '+1234567890' });

      expect(redisClientMock.set).toHaveBeenCalled();
      expect(result).toEqual({ message: 'OTP sent successfully' });
    });

    it('uses the fixed dev code when SMS_PROVIDER is none', async () => {
      await authService.sendOtp({ phoneNumber: '+1234567890' });

      expect(redisClientMock.set).toHaveBeenCalledWith(
        '+1234567890',
        '123456',
        'EX',
        180,
      );
      expect(smsSenderMock.send).toHaveBeenCalledWith(
        '+1234567890',
        'Your Ciro verification code is:\n123456\nIt expires in 3 minutes. Do not share it with anyone.',
      );
    });

    it('sends a random 6-digit code when SMS_PROVIDER is taqnyat', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'SMS_PROVIDER' ? 'taqnyat' : null,
      );

      await authService.sendOtp({ phoneNumber: '+966500000000' });

      const stored = redisClientMock.set.mock.calls[0][1];
      expect(stored).toMatch(/^\d{6}$/);
      expect(smsSenderMock.send).toHaveBeenCalledWith(
        '+966500000000',
        expect.stringContaining(`is:\n${stored}\n`),
      );
    });

    it('never uses the dev code in production, even without an SMS provider', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'NODE_ENV' ? 'production' : null,
      );
      const codes = new Set<string>();

      for (let i = 0; i < 5; i++) {
        await authService.sendOtp({ phoneNumber: '+966500000000' });
        codes.add(redisClientMock.set.mock.calls[i][1]);
      }

      expect(codes.size).toBeGreaterThan(1);
      expect([...codes].every((code) => /^\d{6}$/.test(code))).toBe(true);
    });

    it('drops the stored code and throws when the SMS fails', async () => {
      smsSenderMock.send.mockRejectedValue(new Error('rejected'));

      await expect(
        authService.sendOtp({ phoneNumber: '+1234567890' }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(redisClientMock.del).toHaveBeenCalledWith('+1234567890');
    });
  });

  describe('verifyOtp', () => {
    it('should throw UnauthorizedException for invalid OTP', async () => {
      redisClientMock.get.mockResolvedValue('654321');

      await expect(
        authService.verifyOtp({ phoneNumber: '+1234567890', code: '123456' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should successfully verify OTP and return tokens', async () => {
      redisClientMock.get.mockResolvedValue('123456');
      usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);

      const result = await authService.verifyOtp({
        phoneNumber: '+1234567890',
        code: '123456',
      });

      expect(redisClientMock.del).toHaveBeenCalled();
      expect(result).toHaveProperty('accessToken');
    });

    describe('attempt limit', () => {
      const phoneNumber = '+1234567890';
      const attemptsKey = `otp-attempts:${phoneNumber}`;

      /** The HTTP status the try is refused with. */
      const refusedWith = async (code: string): Promise<number> => {
        const error: unknown = await authService
          .verifyOtp({ phoneNumber, code })
          .then(
            () => undefined,
            (rejection: unknown) => rejection,
          );
        if (!(error instanceof HttpException)) {
          throw new Error(`Expected an HTTP refusal, got ${String(error)}`);
        }
        return error.getStatus();
      };

      const failFiveTries = async () => {
        redisClientMock.get.mockResolvedValue('654321');
        for (let attempt = 1; attempt <= 5; attempt++) {
          expect(await refusedWith('123456')).toBe(HttpStatus.UNAUTHORIZED);
        }
      };

      it('counts each try in one MULTI that sets the window before counting', async () => {
        redisClientMock.get.mockResolvedValue('654321');

        expect(await refusedWith('123456')).toBe(HttpStatus.UNAUTHORIZED);

        expect(redisClientMock.multi).toHaveBeenCalledTimes(1);
        const [chain] = multiChains;
        expect(chain.set).toHaveBeenCalledWith(attemptsKey, 0, 'EX', 900, 'NX');
        expect(chain.incr).toHaveBeenCalledWith(attemptsKey);
        expect(chain.set.mock.invocationCallOrder[0]).toBeLessThan(
          chain.incr.mock.invocationCallOrder[0],
        );
        expect(chain.exec).toHaveBeenCalledTimes(1);
      });

      it('refuses the sixth try with 429 without reading the code', async () => {
        await failFiveTries();

        expect(await refusedWith('123456')).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect(redisClientMock.get).toHaveBeenCalledTimes(5);
        expect(usersService.findByPhoneNumber).not.toHaveBeenCalled();
        expect(usersService.create).not.toHaveBeenCalled();
      });

      it('refuses the right code once the limit is reached', async () => {
        await failFiveTries();
        redisClientMock.get.mockResolvedValue('123456');
        usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);

        expect(await refusedWith('123456')).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect(jwtService.signAsync).not.toHaveBeenCalled();
      });

      it('keeps counting when a new code is sent', async () => {
        await failFiveTries();
        // With SMS_PROVIDER unset the new code is the dev code, 123456.
        await authService.sendOtp({ phoneNumber });
        redisClientMock.get.mockResolvedValue('123456');

        expect(await refusedWith('123456')).toBe(HttpStatus.TOO_MANY_REQUESTS);
      });

      it('clears the count with the code after a successful login', async () => {
        redisClientMock.get.mockResolvedValue('654321');
        for (let attempt = 1; attempt <= 4; attempt++) {
          await refusedWith('123456');
        }
        redisClientMock.get.mockResolvedValue('123456');
        usersService.findByPhoneNumber.mockResolvedValue(mockUser as any);

        await authService.verifyOtp({ phoneNumber, code: '123456' });

        expect(redisClientMock.del).toHaveBeenCalledWith(
          phoneNumber,
          attemptsKey,
        );
        expect(attemptCounts.has(attemptsKey)).toBe(false);
      });

      it('refuses the try when it cannot be counted', async () => {
        redisClientMock.multi.mockReturnValueOnce({
          set: jest.fn().mockReturnThis(),
          incr: jest.fn().mockReturnThis(),
          exec: jest.fn().mockResolvedValue(null),
        });
        redisClientMock.get.mockResolvedValue('123456');

        await expect(
          authService.verifyOtp({ phoneNumber, code: '123456' }),
        ).rejects.toThrow('Could not count the login code attempt');
        expect(redisClientMock.get).not.toHaveBeenCalled();
      });
    });
  });
});
