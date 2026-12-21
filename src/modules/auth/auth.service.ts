import {
  Injectable,
  UnauthorizedException,
  Inject,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { createHash, randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import * as bcrypt from 'bcrypt';
import { AuthSessionsRepository } from './auth-sessions.repository';
import {
  SessionDeviceType,
  SessionRevokedReason,
} from './schemas/auth-session.schema';
import {
  FamilyLink,
  FamilyLinkDocument,
} from '../family-core/schemas/family-link.schema';
import { DeviceTokensRepository } from '../notifications/device-tokens.repository';
import { watchRequiresLinkedChild } from '../family-core/allowance-errors';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';

// Load-bearing per Flutter contract (specs/009-persistent-session): the Flutter
// client treats these two 401 message strings as the only terminal session signals.
// Any rename here MUST be coordinated with TokenRefreshService._isRevocationResponse().
export const AUTH_ERR_REVOKED = 'Refresh token revoked';
export const AUTH_ERR_INVALID_OR_EXPIRED = 'Invalid or expired refresh token';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    @Inject('REDIS_CLIENT') private redisClient: Redis,
    // 026 (research R8): per-device watch sessions. Optional so the phone-only
    // flows (and their older tests) keep working without them.
    @Optional() private authSessions?: AuthSessionsRepository,
    @Optional() private deviceTokens?: DeviceTokensRepository,
    // Read directly instead of importing FamilyCoreModule: that module imports
    // ChatModule, which already imports AuthModule, so importing it would be a cycle.
    @Optional()
    @InjectModel(FamilyLink.name)
    private familyLinks?: Model<FamilyLinkDocument>,
    // Ends a logged-out phone's open sockets. Optional for older test setups.
    @Optional() private wsSessions?: WsSessionsService,
  ) {}

  async sendOtp(sendOtpDto: SendOtpDto): Promise<{ message: string }> {
    const { phoneNumber } = sendOtpDto;

    // TODO: TEMPORARY WORKAROUND - REMOVE BEFORE PRODUCTION
    // Hardcode OTP to 123456 and log to specific fixed email for testing
    const otp = '123456';
    const fixedEmail = 'zeyadmostafa201@gmail.com';

    // Save to Redis with 3-minute expiration (180 seconds)
    await this.redisClient.set(phoneNumber, otp, 'EX', 180);

    // In a real app, integrate SMS provider (Twilio/Firebase)
    console.log(
      `[OTP GENERATED] sending to fixed email: ${fixedEmail} (requested for: ${phoneNumber}), code: ${otp}`,
    );

    return { message: 'OTP sent successfully' };
  }

  async verifyOtp(verifyOtpDto: VerifyOtpDto) {
    const { phoneNumber, code } = verifyOtpDto;

    const storedOtp = await this.redisClient.get(phoneNumber);
    if (!storedOtp || storedOtp !== code) {
      throw new UnauthorizedException('Invalid or expired OTP');
    }

    // Check if user exists, if not create
    let user = await this.usersService.findByPhoneNumber(phoneNumber);
    if (!user) {
      user = await this.usersService.create({
        phoneNumber,
        name: 'New User', // Default name until they update their profile
        isPhoneVerified: true,
      });
    } else if (!user.isPhoneVerified) {
      // If it exists but wasn't verified, verify it
      user.isPhoneVerified = true;
      await user.save();
    }

    // Clear the OTP
    await this.redisClient.del(phoneNumber);

    return this.generateAuthResponse(user);
  }

  async register(registerDto: RegisterDto) {
    const { name, phoneNumber, email, password } = registerDto;

    // Check if user already exists
    if (phoneNumber) {
      const existingPhone =
        await this.usersService.findByPhoneNumber(phoneNumber);
      if (existingPhone)
        throw new ConflictException(
          'User with this phone number already exists',
        );
    }
    if (email) {
      const existingEmail = await this.usersService.findByEmail(email);
      if (existingEmail)
        throw new ConflictException('User with this email already exists');
    }

    // usersService.create handles bcrypt hashing internally
    const user = await this.usersService.create({
      name,
      phoneNumber,
      email,
      password,
      isPhoneVerified: false,
    });

    return this.generateAuthResponse(user);
  }

  async refreshTokens(refreshTokenDto: RefreshTokenDto) {
    const { refreshToken } = refreshTokenDto;

    let payload: { sub: string; phoneNumber: string; sid?: string };
    try {
      payload = await this.jwtService.verifyAsync(refreshToken, {
        secret:
          this.configService.get<string>('JWT_SECRET') || 'default-secret',
      });
    } catch {
      throw new UnauthorizedException(AUTH_ERR_INVALID_OR_EXPIRED);
    }

    const user = await this.usersService.findById(payload.sub);

    // 026: a token with `sid` belongs to a device session and rotates inside it.
    if (payload.sid) {
      if (!user) throw new UnauthorizedException(AUTH_ERR_REVOKED);
      return this.refreshDeviceSession(user, payload.sid, refreshToken);
    }

    if (!user || user.refreshToken !== refreshToken) {
      throw new UnauthorizedException(AUTH_ERR_REVOKED);
    }

    // A token issued before phone sessions existed: move it to a session of
    // its own and retire it, so it cannot be replayed.
    if (this.authSessions) {
      await this.usersService.updateRefreshToken(user._id.toString(), null);
    }
    return this.generateAuthResponse(user);
  }

  /**
   * Phone logout. Ends only the session the refresh token belongs to; the
   * user's other phones and watch stay signed in. Idempotent: a session that
   * is already revoked or rotated past this token is left as it is. An
   * expired token still logs out (the session record is closed either way).
   * A token issued before phone sessions clears `user.refreshToken` instead.
   */
  async logout(refreshToken: string, deviceToken?: string): Promise<void> {
    let payload: { sub?: string; sid?: string; typ?: string };
    try {
      payload = await this.jwtService.verifyAsync(refreshToken, {
        secret:
          this.configService.get<string>('JWT_SECRET') || 'default-secret',
        ignoreExpiration: true,
      });
    } catch {
      throw new UnauthorizedException(AUTH_ERR_INVALID_OR_EXPIRED);
    }
    if (!payload.sub || payload.typ !== 'refresh') {
      throw new UnauthorizedException(AUTH_ERR_INVALID_OR_EXPIRED);
    }
    const userId = payload.sub;

    if (payload.sid) {
      const revoked = await this.authSessions?.revokePhoneSession(
        payload.sid,
        userId,
        this.sha256(refreshToken),
      );
      // Only after a real revoke: an old rotated token must not be able to
      // drop the phone's live sockets.
      if (revoked) this.wsSessions?.disconnectSession(payload.sid, 'logout');
    } else {
      const user = await this.usersService.findById(userId);
      if (user?.refreshToken === refreshToken) {
        await this.usersService.updateRefreshToken(userId, null);
      }
    }

    if (deviceToken) {
      await this.deviceTokens?.deleteTokenForUser(userId, deviceToken);
    }
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /**
   * Signs an access/refresh pair that carries the session id and a unique
   * `jti`. Phone tokens also carry `dev: 'phone'` (see JwtStrategy); watch
   * tokens are unchanged.
   */
  private async signSessionTokens(
    user: any,
    sessionId: string,
    deviceType: SessionDeviceType = 'watch',
  ) {
    const payload = {
      sub: user._id.toString(),
      phoneNumber: user.phoneNumber,
      name: user.name,
      sid: sessionId,
      ...(deviceType === 'phone' ? { dev: 'phone' } : {}),
    };
    const accessTokenExpiresIn =
      this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') || '15m';
    const refreshTokenExpiresIn =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '365d';
    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(
        { ...payload, jti: randomUUID() },
        { expiresIn: accessTokenExpiresIn as any },
      ),
      this.jwtService.signAsync(
        { ...payload, typ: 'refresh', jti: randomUUID() },
        { expiresIn: refreshTokenExpiresIn as any },
      ),
    ]);
    return { accessToken, refreshToken };
  }

  /**
   * 026 (R8, contracts/rest-api.md): mints a watch session for a linked child.
   * Any previous watch session is revoked (`replaced`). The phone's own
   * refresh token is untouched.
   */
  async createDeviceSession(userId: string) {
    // An explicit ObjectId: these schemas do not auto-cast a string in a filter.
    const link = await this.familyLinks!.findOne({
      childUserId: new Types.ObjectId(userId),
      status: 'active',
    }).exec();
    if (!link) throw watchRequiresLinkedChild();
    const user = await this.usersService.findById(userId);
    if (!user) throw watchRequiresLinkedChild();

    await this.revokeDeviceSession(userId, 'replaced');
    const sessionId = new Types.ObjectId();
    const tokens = await this.signSessionTokens(user, sessionId.toString());
    await this.authSessions!.create(
      userId,
      this.sha256(tokens.refreshToken),
      sessionId,
    );
    return { sessionId: sessionId.toString(), ...tokens };
  }

  /**
   * Idempotent. Also disconnects the revoked watch session's open sockets
   * (`sessionRevoked { reason }` first), and deletes the user's `apns-watch`
   * device tokens so a signed-out watch gets no more background pushes.
   */
  async revokeDeviceSession(
    userId: string,
    reason: SessionRevokedReason,
  ): Promise<void> {
    const revoked = await this.authSessions!.revokeActiveForUser(
      userId,
      reason,
    );
    // End the revoked watch session's open sockets (unlink, sign-out, or a
    // new watch session replacing it).
    for (const sessionId of revoked) {
      this.wsSessions?.disconnectSession(sessionId, reason);
    }
    await this.deviceTokens!.deleteByUserAndPlatform(userId, 'apns-watch');
  }

  private async refreshDeviceSession(
    user: any,
    sid: string,
    presentedToken: string,
  ) {
    const session = await this.authSessions!.findById(sid);
    if (
      !session ||
      session.status !== 'active' ||
      !session.userId.equals(user._id)
    ) {
      throw new UnauthorizedException(AUTH_ERR_REVOKED);
    }
    const presentedHash = this.sha256(presentedToken);
    if (session.refreshTokenHash !== presentedHash) {
      throw new UnauthorizedException(AUTH_ERR_REVOKED);
    }
    const tokens = await this.signSessionTokens(
      user,
      sid,
      session.deviceType ?? 'watch',
    );
    const rotated = await this.authSessions!.rotate(
      session._id,
      presentedHash,
      this.sha256(tokens.refreshToken),
      jwtExpiry(tokens.refreshToken),
    );
    if (!rotated) throw new UnauthorizedException(AUTH_ERR_REVOKED);
    const userObj = user.toObject();
    delete userObj.password;
    delete userObj.refreshToken;
    return { ...tokens, user: userObj };
  }

  async login(loginDto: LoginDto) {
    const { phoneNumber, email, password } = loginDto;

    let user;
    if (phoneNumber) {
      user = await this.usersService.findByPhoneNumber(phoneNumber);
    } else if (email) {
      user = await this.usersService.findByEmail(email);
    }

    if (!user || !user.password) {
      // If user registered with OTP only, they might not have a password
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.generateAuthResponse(user);
  }

  /**
   * Tokens for a phone login (OTP, register, password login, legacy refresh).
   * Each login gets its own `phone` session, so logging in on a second phone
   * leaves the first one signed in. Without the sessions repository (older
   * test setups) it falls back to the single `user.refreshToken`.
   */
  private async generateAuthResponse(user: any) {
    if (this.authSessions) return this.createPhoneSession(user);

    const payload = {
      sub: user._id.toString(),
      phoneNumber: user.phoneNumber,
      name: user.name,
    };

    const accessTokenExpiresIn =
      this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') || '15m';
    const refreshTokenExpiresIn =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '365d';

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        expiresIn: accessTokenExpiresIn as any,
      }),
      // 026 (F5): a refresh token must never work as a bearer access token.
      this.jwtService.signAsync(
        { ...payload, typ: 'refresh' },
        { expiresIn: refreshTokenExpiresIn as any },
      ),
    ]);

    await this.usersService.updateRefreshToken(
      user._id.toString(),
      refreshToken,
    );

    const userObj = user.toObject();
    delete userObj.password;
    delete userObj.refreshToken;

    return {
      accessToken,
      refreshToken,
      user: userObj,
    };
  }

  private async createPhoneSession(user: {
    _id: Types.ObjectId | string;
    toObject(): Record<string, unknown>;
  }) {
    const sessionId = new Types.ObjectId();
    const tokens = await this.signSessionTokens(
      user,
      sessionId.toString(),
      'phone',
    );
    await this.authSessions!.create(
      user._id.toString(),
      this.sha256(tokens.refreshToken),
      sessionId,
      'phone',
      jwtExpiry(tokens.refreshToken),
    );
    const userObj = user.toObject();
    delete userObj.password;
    delete userObj.refreshToken;
    return { ...tokens, user: userObj };
  }
}

/**
 * The `exp` of a JWT we just signed, or undefined if it has none. Decodes
 * the payload only: the signature is ours.
 */
function jwtExpiry(token: string): Date | undefined {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    const { exp } = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as { exp?: unknown };
    return typeof exp === 'number' ? new Date(exp * 1000) : undefined;
  } catch {
    return undefined;
  }
}
