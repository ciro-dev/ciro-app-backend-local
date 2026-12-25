import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { SMS_SENDER } from '../../common/sms/sms-sender.port';
import { SmsLimits } from '../../common/sms/sms-limits.service';
import { AuthService, AUTH_ERR_REVOKED } from './auth.service';
import { AuthModule } from './auth.module';
import { JwtStrategy } from './strategies/jwt.strategy';
import { AuthSessionsRepository } from './auth-sessions.repository';
import { UsersService } from '../users/users.service';
import { DeviceTokensRepository } from '../notifications/device-tokens.repository';
import { FamilyLink } from '../family-core/schemas/family-link.schema';
import { FamilyCoreModule } from '../family-core/family-core.module';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

/** 026 (T162, research R8): per-device watch sessions and the refresh-token hardening. */
/** `exp` of every token the mocked JwtService signs. */
const TOKEN_EXP = 2_000_000_000;
const TOKEN_EXPIRY = new Date(TOKEN_EXP * 1000);

/** A unique JWT-shaped token whose payload carries TOKEN_EXP. */
function fakeJwt(n: number): string {
  const payload = Buffer.from(JSON.stringify({ n, exp: TOKEN_EXP })).toString(
    'base64url',
  );
  return `header.${payload}.sig`;
}

describe('AuthService device sessions (026)', () => {
  const userId = new Types.ObjectId();
  const user = {
    _id: userId,
    name: 'Sara',
    phoneNumber: '+9665',
    refreshToken: 'phone-refresh',
    toObject: () => ({
      _id: userId,
      name: 'Sara',
      password: 'x',
      refreshToken: 'y',
    }),
  };

  let service: AuthService;
  let jwt: { signAsync: jest.Mock; verifyAsync: jest.Mock };
  let users: Record<string, jest.Mock>;
  let sessions: Record<string, jest.Mock>;
  let tokens: Record<string, jest.Mock>;
  let familyLinks: { findOne: jest.Mock };
  let counter: number;
  let linked: boolean;
  let wsSessions: { disconnectSession: jest.Mock };

  beforeEach(async () => {
    counter = 0;
    wsSessions = { disconnectSession: jest.fn() };
    linked = true;
    jwt = {
      signAsync: jest.fn(() => Promise.resolve(fakeJwt(++counter))),
      verifyAsync: jest.fn(),
    };
    users = {
      findById: jest.fn().mockResolvedValue(user),
      findByPhoneNumber: jest
        .fn()
        .mockResolvedValue({ ...user, isPhoneVerified: true }),
      updateRefreshToken: jest.fn(),
    };
    sessions = {
      create: jest.fn().mockResolvedValue({}),
      findById: jest.fn(),
      rotate: jest.fn(),
      revokeActiveForUser: jest.fn().mockResolvedValue([]),
    };
    tokens = {
      deleteByUserAndPlatform: jest.fn().mockResolvedValue(undefined),
    };
    familyLinks = {
      findOne: jest.fn(() => ({
        exec: () => Promise.resolve(linked ? { status: 'active' } : null),
      })),
    };
    const mod = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: users },
        { provide: JwtService, useValue: jwt },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(),
            getOrThrow: () => 's',
          },
        },
        {
          provide: 'REDIS_CLIENT',
          useValue: {
            get: jest.fn().mockResolvedValue('123456'),
            del: jest.fn().mockResolvedValue(1),
            // The login code attempt counter: every login here is a first try.
            multi: jest.fn(() => ({
              set: jest.fn().mockReturnThis(),
              incrby: jest.fn().mockReturnThis(),
              exec: jest.fn().mockResolvedValue([
                [null, 'OK'],
                [null, 1],
              ]),
            })),
          },
        },
        { provide: SMS_SENDER, useValue: { send: jest.fn() } },
        {
          provide: SmsLimits,
          useValue: { reserve: () => Promise.resolve(jest.fn()) },
        },
        { provide: AuthSessionsRepository, useValue: sessions },
        { provide: DeviceTokensRepository, useValue: tokens },
        { provide: getModelToken(FamilyLink.name), useValue: familyLinks },
        { provide: WsSessionsService, useValue: wsSessions },
      ],
    }).compile();
    service = mod.get(AuthService);
  });

  const errMessage = async (p: Promise<unknown>) =>
    (
      (await p.then(
        () => null,
        (e: unknown) => e,
      )) as UnauthorizedException | null
    )?.message;

  describe('createDeviceSession', () => {
    it('returns tokens carrying `sid`, stores only the refresh token hash, and leaves the phone token alone', async () => {
      const res = await service.createDeviceSession(userId.toString());
      expect(res.sessionId).toMatch(/^[0-9a-f]{24}$/);
      const [accessPayload] = jwt.signAsync.mock.calls[0];
      const [refreshPayload] = jwt.signAsync.mock.calls[1];
      expect(accessPayload).toMatchObject({
        sub: userId.toString(),
        sid: res.sessionId,
      });
      expect(accessPayload.typ).toBeUndefined();
      expect(accessPayload).not.toHaveProperty('dev');
      expect(refreshPayload).not.toHaveProperty('dev');
      expect(refreshPayload).toMatchObject({
        sid: res.sessionId,
        typ: 'refresh',
      });
      expect(accessPayload.jti).not.toBe(refreshPayload.jti);
      expect(sessions.create).toHaveBeenCalledWith(
        userId.toString(),
        sha(res.refreshToken),
        expect.anything(),
      );
      expect(users.updateRefreshToken).not.toHaveBeenCalled();
    });

    it('revokes the previous watch session as `replaced` and deletes the user’s apns-watch tokens', async () => {
      await service.createDeviceSession(userId.toString());
      expect(sessions.revokeActiveForUser).toHaveBeenCalledWith(
        userId.toString(),
        'replaced',
      );
      expect(tokens.deleteByUserAndPlatform).toHaveBeenCalledWith(
        userId.toString(),
        'apns-watch',
      );
      expect(
        sessions.revokeActiveForUser.mock.invocationCallOrder[0],
      ).toBeLessThan(sessions.create.mock.invocationCallOrder[0]);
    });

    it('a non-child gets 403 WATCH_REQUIRES_LINKED_CHILD', async () => {
      linked = false;
      const err = (await service.createDeviceSession(userId.toString()).then(
        () => null,
        (e: unknown) => e,
      )) as { getStatus: () => number; getResponse: () => { error: string } };
      expect(err.getStatus()).toBe(403);
      expect(err.getResponse().error).toBe('WATCH_REQUIRES_LINKED_CHILD');
      expect(sessions.create).not.toHaveBeenCalled();
    });

    it('reads family_links directly with the child id and active status', async () => {
      await service.createDeviceSession(userId.toString());
      expect(familyLinks.findOne).toHaveBeenCalledWith({
        childUserId: userId,
        status: 'active',
      });
    });
  });

  describe('refreshTokens with a session id', () => {
    const sid = new Types.ObjectId();
    const oldToken = 'watch-refresh-1';
    const session = () => ({
      _id: sid,
      userId,
      status: 'active',
      refreshTokenHash: sha(oldToken),
    });

    beforeEach(() => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid: sid.toString(),
      });
      sessions.findById.mockResolvedValue(session());
      sessions.rotate.mockResolvedValue({});
    });

    it('rotates the hash inside that session and never touches the phone’s refresh token', async () => {
      const res = await service.refreshTokens({ refreshToken: oldToken });
      expect(sessions.rotate).toHaveBeenCalledWith(
        sid,
        sha(oldToken),
        sha(res.refreshToken),
        TOKEN_EXPIRY,
      );
      expect(res.refreshToken).not.toBe(oldToken);
      expect(users.updateRefreshToken).not.toHaveBeenCalled();
      const [payload] = jwt.signAsync.mock.calls[1];
      expect(payload).toMatchObject({ sid: sid.toString(), typ: 'refresh' });
      expect(res.user).not.toHaveProperty('password');
    });

    it('reusing an old token → 401 "Refresh token revoked"', async () => {
      sessions.findById.mockResolvedValue({
        ...session(),
        refreshTokenHash: sha('already-rotated'),
      });
      expect(
        await errMessage(service.refreshTokens({ refreshToken: oldToken })),
      ).toBe(AUTH_ERR_REVOKED);
      expect(sessions.rotate).not.toHaveBeenCalled();
    });

    it('losing a concurrent rotation → 401 "Refresh token revoked"', async () => {
      sessions.rotate.mockResolvedValue(null);
      expect(
        await errMessage(service.refreshTokens({ refreshToken: oldToken })),
      ).toBe(AUTH_ERR_REVOKED);
    });

    it('a revoked or missing session, or one that belongs to someone else → 401 revoked', async () => {
      sessions.findById.mockResolvedValue({ ...session(), status: 'revoked' });
      expect(
        await errMessage(service.refreshTokens({ refreshToken: oldToken })),
      ).toBe(AUTH_ERR_REVOKED);
      sessions.findById.mockResolvedValue(null);
      expect(
        await errMessage(service.refreshTokens({ refreshToken: oldToken })),
      ).toBe(AUTH_ERR_REVOKED);
      sessions.findById.mockResolvedValue({
        ...session(),
        userId: new Types.ObjectId(),
      });
      expect(
        await errMessage(service.refreshTokens({ refreshToken: oldToken })),
      ).toBe(AUTH_ERR_REVOKED);
    });

    it('a malformed or expired token keeps the other terminal message', async () => {
      jwt.verifyAsync.mockRejectedValue(new Error('jwt expired'));
      expect(
        await errMessage(service.refreshTokens({ refreshToken: 'x' })),
      ).toBe('Invalid or expired refresh token');
    });
  });

  describe('phone sessions (one per phone login)', () => {
    const login = () =>
      service.verifyOtp({ phoneNumber: '+9665', code: '123456' });

    it('each login gets its own phone session; the user’s single refresh token is not used', async () => {
      const first = await login();
      const second = await login();

      expect(sessions.create).toHaveBeenCalledTimes(2);
      const [a, b] = sessions.create.mock.calls as [
        string,
        string,
        Types.ObjectId,
        string,
      ][];
      expect(a[0]).toBe(userId.toString());
      expect(a[1]).toBe(sha(first.refreshToken));
      expect(b[1]).toBe(sha(second.refreshToken));
      expect(a[3]).toBe('phone');
      expect(b[3]).toBe('phone');
      expect(a[2].equals(b[2])).toBe(false);
      expect(users.updateRefreshToken).not.toHaveBeenCalled();
      expect(first.user).not.toHaveProperty('password');
    });

    it('a phone login never revokes the watch session, or the other phones', async () => {
      await login();
      await login();
      expect(sessions.revokeActiveForUser).not.toHaveBeenCalled();
    });

    it('phone tokens carry the session id and dev: "phone"; only the refresh token has typ', async () => {
      await login();
      const [access, refresh] = (
        jwt.signAsync.mock.calls as [Record<string, unknown>][]
      ).map(([payload]) => payload);
      const sid = (
        sessions.create.mock.calls[0] as [string, string, Types.ObjectId]
      )[2].toString();
      expect(access).toMatchObject({ sid, dev: 'phone' });
      expect(access).not.toHaveProperty('typ');
      expect(refresh).toMatchObject({ sid, dev: 'phone', typ: 'refresh' });
    });

    it('two phones refresh independently, each inside its own session', async () => {
      const sidA = new Types.ObjectId();
      const sidB = new Types.ObjectId();
      const stored = new Map([
        [sidA.toString(), 'phone-a-1'],
        [sidB.toString(), 'phone-b-1'],
      ]);
      sessions.findById.mockImplementation((id: string) =>
        Promise.resolve({
          _id: new Types.ObjectId(id),
          userId,
          deviceType: 'phone',
          status: 'active',
          refreshTokenHash: sha(stored.get(id)!),
        }),
      );
      sessions.rotate.mockResolvedValue({});

      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid: sidA.toString(),
      });
      await service.refreshTokens({ refreshToken: 'phone-a-1' });
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid: sidB.toString(),
      });
      await service.refreshTokens({ refreshToken: 'phone-b-1' });

      const rotated = (
        sessions.rotate.mock.calls as [Types.ObjectId, string, string][]
      ).map(([id, expected]) => [id.toString(), expected]);
      expect(rotated).toEqual([
        [sidA.toString(), sha('phone-a-1')],
        [sidB.toString(), sha('phone-b-1')],
      ]);
      // The rotated phone tokens stay phone tokens.
      const [refreshA] = jwt.signAsync.mock.calls[1] as [unknown];
      expect(refreshA).toMatchObject({ sid: sidA.toString(), dev: 'phone' });
      expect(users.updateRefreshToken).not.toHaveBeenCalled();
    });
  });

  describe('legacy phone refresh path', () => {
    it('moves a token issued before phone sessions to a session of its own and retires it', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: userId.toString() });
      const res = await service.refreshTokens({
        refreshToken: 'phone-refresh',
      });
      expect(sessions.findById).not.toHaveBeenCalled();
      expect(users.updateRefreshToken).toHaveBeenCalledWith(
        userId.toString(),
        null,
      );
      expect(sessions.create).toHaveBeenCalledWith(
        userId.toString(),
        sha(res.refreshToken),
        expect.any(Types.ObjectId),
        'phone',
        TOKEN_EXPIRY,
      );
    });

    it('still rejects a stale phone token', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: userId.toString() });
      expect(
        await errMessage(service.refreshTokens({ refreshToken: 'old' })),
      ).toBe(AUTH_ERR_REVOKED);
    });

    it('newly minted refresh tokens carry typ: "refresh"; access tokens do not (F5)', async () => {
      jwt.verifyAsync.mockResolvedValue({ sub: userId.toString() });
      await service.refreshTokens({ refreshToken: 'phone-refresh' });
      const [access] = jwt.signAsync.mock.calls[0];
      const [refresh] = jwt.signAsync.mock.calls[1];
      expect(refresh.typ).toBe('refresh');
      expect(access.typ).toBeUndefined();
    });
  });

  describe('logout (phone)', () => {
    const sid = new Types.ObjectId().toString();

    beforeEach(() => {
      sessions.revokePhoneSession = jest.fn().mockResolvedValue(true);
      tokens.deleteTokenForUser = jest.fn().mockResolvedValue(undefined);
    });

    it('revokes only the session of the presented token, checked against its current hash', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid,
        typ: 'refresh',
      });

      await service.logout('phone-a-2');

      expect(sessions.revokePhoneSession).toHaveBeenCalledWith(
        sid,
        userId.toString(),
        sha('phone-a-2'),
      );
      // Not the watch, not the other phones.
      expect(sessions.revokeActiveForUser).not.toHaveBeenCalled();
      expect(tokens.deleteTokenForUser).not.toHaveBeenCalled();
      // Its open sockets are ended too.
      expect(wsSessions.disconnectSession).toHaveBeenCalledWith(sid, 'logout');
    });

    it('accepts an expired refresh token', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid,
        typ: 'refresh',
      });

      await service.logout('phone-a-2');

      expect(jwt.verifyAsync).toHaveBeenCalledWith(
        'phone-a-2',
        expect.objectContaining({ ignoreExpiration: true }),
      );
    });

    it('is idempotent: an already revoked session is not an error', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid,
        typ: 'refresh',
      });
      sessions.revokePhoneSession.mockResolvedValue(false);

      await expect(service.logout('phone-a-2')).resolves.toBeUndefined();
      // Nothing revoked (already revoked, or an old rotated token): the
      // phone's live sockets are left alone.
      expect(wsSessions.disconnectSession).not.toHaveBeenCalled();
    });

    it('removes this phone’s push tokens for this user when given', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        sid,
        typ: 'refresh',
      });

      await service.logout('phone-a-2', 'fcm-token-a', 'voip-token-a');

      expect(tokens.deleteTokenForUser).toHaveBeenCalledWith(
        userId.toString(),
        'fcm-token-a',
      );
      expect(tokens.deleteTokenForUser).toHaveBeenCalledWith(
        userId.toString(),
        'voip-token-a',
      );
    });

    it('a token issued before phone sessions clears the user’s stored token, if it is still that one', async () => {
      jwt.verifyAsync.mockResolvedValue({
        sub: userId.toString(),
        typ: 'refresh',
      });

      await service.logout('old');
      expect(users.updateRefreshToken).not.toHaveBeenCalled();

      await service.logout('phone-refresh');
      expect(users.updateRefreshToken).toHaveBeenCalledWith(
        userId.toString(),
        null,
      );
      expect(sessions.revokePhoneSession).not.toHaveBeenCalled();
    });

    it('rejects a bad token, or an access token, with 401', async () => {
      jwt.verifyAsync.mockRejectedValue(new Error('invalid signature'));
      expect(await errMessage(service.logout('x'))).toBe(
        'Invalid or expired refresh token',
      );

      jwt.verifyAsync.mockResolvedValue({ sub: userId.toString(), sid });
      expect(await errMessage(service.logout('access'))).toBe(
        'Invalid or expired refresh token',
      );
      expect(sessions.revokePhoneSession).not.toHaveBeenCalled();
    });
  });

  describe('revokeDeviceSession', () => {
    it('is idempotent and deletes the user’s apns-watch device tokens', async () => {
      sessions.revokeActiveForUser.mockResolvedValue([]);
      await service.revokeDeviceSession(userId.toString(), 'logout');
      await service.revokeDeviceSession(userId.toString(), 'logout');
      expect(sessions.revokeActiveForUser).toHaveBeenCalledWith(
        userId.toString(),
        'logout',
      );
      expect(tokens.deleteByUserAndPlatform).toHaveBeenCalledTimes(2);
      expect(tokens.deleteByUserAndPlatform).toHaveBeenCalledWith(
        userId.toString(),
        'apns-watch',
      );
      // Nothing was active: no sockets to end.
      expect(wsSessions.disconnectSession).not.toHaveBeenCalled();
    });

    it('on unlink, disconnects the revoked watch session’s open sockets', async () => {
      sessions.revokeActiveForUser.mockResolvedValue(['watch-sid-1']);

      await service.revokeDeviceSession(userId.toString(), 'unlinked');

      expect(wsSessions.disconnectSession).toHaveBeenCalledTimes(1);
      expect(wsSessions.disconnectSession).toHaveBeenCalledWith(
        'watch-sid-1',
        'unlinked',
      );
      expect(
        sessions.revokeActiveForUser.mock.invocationCallOrder[0],
      ).toBeLessThan(wsSessions.disconnectSession.mock.invocationCallOrder[0]);
    });

    it('a new watch session ends the replaced one’s sockets', async () => {
      sessions.revokeActiveForUser.mockResolvedValue(['old-watch-sid']);

      await service.createDeviceSession(userId.toString());

      expect(wsSessions.disconnectSession).toHaveBeenCalledWith(
        'old-watch-sid',
        'replaced',
      );
    });
  });

  describe('JwtStrategy hardening', () => {
    const strategy = (active = true, userDeleted = false) =>
      new JwtStrategy(
        { getOrThrow: () => 'secret' } as never,
        {
          isActive: jest.fn().mockResolvedValue(active),
          isAccountClosed: jest.fn().mockResolvedValue(userDeleted),
        } as never,
      );

    it('rejects a refresh token used as a bearer token (F5)', async () => {
      await expect(
        strategy().validate({ sub: 'u1', phoneNumber: '+1', typ: 'refresh' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('accepts an ordinary access token', async () => {
      await expect(
        strategy().validate({ sub: 'u1', phoneNumber: '+1' }),
      ).resolves.toEqual({ userId: 'u1', phoneNumber: '+1' });
    });

    it('refuses a token without a session once the account is deleted', async () => {
      await expect(
        strategy(true, true).validate({ sub: 'u1', phoneNumber: '+1' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('a watch access token stops working the moment its session is revoked', async () => {
      await expect(
        strategy(false).validate({ sub: 'u1', phoneNumber: '+1', sid: 's1' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(
        strategy(true).validate({ sub: 'u1', phoneNumber: '+1', sid: 's1' }),
      ).resolves.toBeDefined();
    });

    it('a phone access token stops working once that phone logs out', async () => {
      const phone = { sub: 'u1', phoneNumber: '+1', sid: 's1', dev: 'phone' };
      await expect(strategy(false).validate(phone)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      await expect(strategy(true).validate(phone)).resolves.toEqual({
        userId: 'u1',
        phoneNumber: '+1',
        sessionId: 's1',
        deviceType: 'phone',
      });
    });

    it('marks a session token without `dev: phone` as a watch', async () => {
      await expect(
        strategy(true).validate({ sub: 'u1', phoneNumber: '+1', sid: 's1' }),
      ).resolves.toEqual({
        userId: 'u1',
        phoneNumber: '+1',
        sessionId: 's1',
        deviceType: 'watch',
      });
    });

    it('still builds with only a ConfigService (older test setups)', async () => {
      const bare = new JwtStrategy({ getOrThrow: () => 'secret' } as never);
      await expect(
        bare.validate({ sub: 'u1', phoneNumber: '+1', sid: 's1' }),
      ).resolves.toBeDefined();
    });
  });

  it('AuthModule does not import FamilyCoreModule: FamilyCore → Chat → Auth would be a module cycle', () => {
    const imports = Reflect.getMetadata('imports', AuthModule) as unknown[];
    expect(imports).not.toContain(FamilyCoreModule);
    expect(
      imports.some(
        (m) =>
          (m as { module?: unknown }).module
            ?.toString()
            .includes('MongooseModule') ||
          (m as { name?: string }).name === 'MongooseModule',
      ),
    ).toBe(true);
  });
});
