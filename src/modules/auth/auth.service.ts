import {
  Injectable,
  UnauthorizedException,
  Inject,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Optional,
  Logger,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { createHash, randomInt, randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import type { JwtSignOptions } from '@nestjs/jwt';
import { DEFAULT_USER_NAME, UsersService } from '../users/users.service';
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
import { SMS_SENDER } from '../../common/sms/sms-sender.port';
import type { SmsSender } from '../../common/sms/sms-sender.port';
import { ChatRoom, ChatRoomDocument } from '../chat/schemas/chat-room.schema';

/** `req.user` as JwtStrategy builds it; session fields only on session tokens. */
export interface PhoneChangeCaller {
  userId: string;
  sessionId?: string;
  deviceType?: SessionDeviceType;
}

/**
 * Phone-change codes live under their own key, never the bare number a login
 * code uses, so a login code cannot move an account and the other way round.
 */
const phoneChangeOtpKey = (userId: string, newPhoneNumber: string) =>
  `phone-change-otp:${userId}:${newPhoneNumber}`;

/** Account-deletion codes have their own key too: no other code deletes one. */
const accountDeletionOtpKey = (userId: string) =>
  `account-deletion-otp:${userId}`;

// Load-bearing per Flutter contract (specs/009-persistent-session): the Flutter
// client treats these two 401 message strings as the only terminal session signals.
// Any rename here MUST be coordinated with TokenRefreshService._isRevocationResponse().
export const AUTH_ERR_REVOKED = 'Refresh token revoked';
export const AUTH_ERR_INVALID_OR_EXPIRED = 'Invalid or expired refresh token';

/** How long a login code stays valid. The SMS text below states it in minutes. */
const OTP_TTL_SECONDS = 180;

/**
 * Login code tries allowed per phone number in one window, right or wrong.
 * A new code does not reset the count, so codes cannot be guessed by asking
 * for more of them. A successful login does.
 */
const OTP_MAX_ATTEMPTS = 5;
const OTP_ATTEMPT_WINDOW_SECONDS = 15 * 60;

const otpAttemptsKey = (phoneNumber: string) => `otp-attempts:${phoneNumber}`;

/** Account-deletion codes have the same limit, counted per user. */
const accountDeletionAttemptsKey = (userId: string) =>
  otpAttemptsKey(`account-deletion:${userId}`);

/**
 * Used only when SMS_PROVIDER=none: no SMS leaves the server, so testers
 * need a code they already know. Never in production (see env.schema.ts too).
 */
const DEV_OTP = '123456';

/**
 * Must match the template approved in the Taqnyat dashboard ("ciro auth sms
 * otp") character for character, line breaks included; only the code may
 * differ. Change both together. The code sits on its own line so it stands
 * out: SMS is plain text, so it cannot be made bigger or bold.
 */
const otpMessage = (code: string) =>
  `Your Ciro verification code is:\n${code}\nIt expires in 3 minutes. Do not share it with anyone.`;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    @Inject('REDIS_CLIENT') private redisClient: Redis,
    @Inject(SMS_SENDER) private smsSender: SmsSender,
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
    // Phone-number change moves group admin rights (stored by number). Read
    // directly: ChatModule imports AuthModule, so importing it is a cycle.
    @Optional()
    @InjectModel(ChatRoom.name)
    private chatRooms?: Model<ChatRoomDocument>,
  ) {}

  async sendOtp(sendOtpDto: SendOtpDto): Promise<{ message: string }> {
    const { phoneNumber } = sendOtpDto;
    await this.storeAndSendOtp(phoneNumber, phoneNumber);
    return { message: 'OTP sent successfully' };
  }

  /**
   * Stores a fresh code under [redisKey] (replacing any earlier one) and
   * texts it to [phoneNumber].
   */
  private async storeAndSendOtp(
    redisKey: string,
    phoneNumber: string,
  ): Promise<void> {
    const usesDevCode =
      (this.configService.get<string>('SMS_PROVIDER') ?? 'none') === 'none' &&
      this.configService.get<string>('NODE_ENV') !== 'production';
    const otp = usesDevCode
      ? DEV_OTP
      : randomInt(0, 1_000_000).toString().padStart(6, '0');

    // A new request replaces any earlier code for this key.
    await this.redisClient.set(redisKey, otp, 'EX', OTP_TTL_SECONDS);

    try {
      await this.smsSender.send(phoneNumber, otpMessage(otp));
    } catch (err) {
      // Never report a code as sent when the provider rejected it: drop the
      // stored code so it cannot be guessed, and tell the app to retry.
      await this.redisClient.del(redisKey);
      this.logger.warn(
        `OTP SMS failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException('Failed to send OTP');
    }
  }

  /**
   * POST /auth/change-phone/send-otp: texts a code to the new number. 400 if
   * it is already the user's number or the caller is a watch, 409 if another
   * account has it.
   */
  async sendPhoneChangeOtp(
    caller: PhoneChangeCaller,
    newPhoneNumber: string,
  ): Promise<{ message: string }> {
    this.assertPhoneCanChangeNumber(caller);
    const user = await this.usersService.findById(caller.userId);
    if (!user) throw new NotFoundException('User not found');
    if (user.phoneNumber === newPhoneNumber) {
      throw new BadRequestException('This is already your phone number');
    }
    if (await this.usersService.findByPhoneNumber(newPhoneNumber)) {
      throw new ConflictException('Phone number is already in use');
    }

    await this.storeAndSendOtp(
      phoneChangeOtpKey(caller.userId, newPhoneNumber),
      newPhoneNumber,
    );
    return { message: 'OTP sent successfully' };
  }

  /**
   * POST /auth/change-phone/verify: checks the code, moves the account to
   * the new number and returns new tokens for this phone (same shape as
   * verify-otp). Also:
   * - replaces the old number with the new one in group admin lists
   *   (`chatrooms.admins` holds phone numbers);
   * - logs out the user's other phones (their tokens carry the old number)
   *   and ends their sockets with `sessionRevoked { reason: 'phone_changed' }`;
   * - deletes the user's phone push tokens except [deviceToken].
   * The watch session is left alone. This phone's open socket still holds
   * the old number: the app must reconnect it with the new access token.
   *
   * A wrong or expired code is a 400, not a 401: the app treats a 401 on an
   * authenticated route as an expired access token.
   */
  async verifyPhoneChange(
    caller: PhoneChangeCaller,
    newPhoneNumber: string,
    code: string,
    deviceToken?: string,
  ) {
    this.assertPhoneCanChangeNumber(caller);
    const { userId, sessionId } = caller;

    const key = phoneChangeOtpKey(userId, newPhoneNumber);
    const storedOtp = await this.redisClient.get(key);
    if (!storedOtp || storedOtp !== code) {
      throw new BadRequestException('Invalid or expired OTP');
    }
    // One use only, even if the change below fails (then ask for a new code).
    await this.redisClient.del(key);

    const before = await this.usersService.findById(userId);
    if (!before) throw new NotFoundException('User not found');
    const oldPhoneNumber = before.phoneNumber;

    const user = await this.usersService.changePhoneNumber(
      userId,
      newPhoneNumber,
    );

    await this.moveGroupAdminRights(userId, oldPhoneNumber, newPhoneNumber);

    if (this.authSessions) {
      const revoked = await this.authSessions.revokeOtherPhoneSessions(
        userId,
        sessionId,
        'phone_changed',
      );
      for (const sid of revoked) {
        this.wsSessions?.disconnectSession(sid, 'phone_changed');
      }
    }
    // A pre-session refresh token on another phone must stop working too.
    await this.usersService.updateRefreshToken(userId, null);

    await this.deletePhonePushTokensExcept(userId, deviceToken);

    return this.reissueTokensForThisPhone(user, sessionId);
  }

  /** Only a phone may change the number: the watch has no SMS flow. */
  private assertPhoneCanChangeNumber(caller: PhoneChangeCaller): void {
    if (caller.deviceType === 'watch') {
      throw new BadRequestException(
        'The phone number can only be changed from the phone',
      );
    }
  }

  /**
   * Swaps the number in every group's admin list. Never throws: the number
   * has already changed and the code is used up, so a failure is logged for
   * ops to repair instead of failing the request.
   */
  private async moveGroupAdminRights(
    userId: string,
    oldPhoneNumber: string,
    newPhoneNumber: string,
  ): Promise<void> {
    if (!this.chatRooms) return; // Older test setups.
    try {
      await this.chatRooms
        .updateMany(
          { admins: oldPhoneNumber },
          { $set: { 'admins.$[old]': newPhoneNumber } },
          { arrayFilters: [{ old: oldPhoneNumber }] },
        )
        .exec();
    } catch (err) {
      this.logger.error(
        `Phone change for user ${userId}: could not move group admin rights to the new number: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Logged-out phones must not keep receiving this account's pushes. */
  private async deletePhonePushTokensExcept(
    userId: string,
    keepToken?: string,
  ): Promise<void> {
    if (!this.deviceTokens) return;
    const tokens = await this.deviceTokens.getTokens(userId);
    for (const t of tokens) {
      if (t.platform === 'apns-watch' || t.token === keepToken) continue;
      await this.deviceTokens.deleteTokenForUser(userId, t.token);
    }
  }

  /**
   * New tokens carrying the new number. A phone session keeps its id (so
   * in-flight requests with the old access token still pass) and gets a new
   * refresh token; the old refresh token stops working. Tokens without a
   * session get a new phone session, as at login.
   */
  private async reissueTokensForThisPhone(user: TokenUser, sessionId?: string) {
    if (this.authSessions && sessionId) {
      const tokens = await this.signSessionTokens(user, sessionId, 'phone');
      const replaced = await this.authSessions.replacePhoneRefreshHash(
        sessionId,
        user._id.toString(),
        this.sha256(tokens.refreshToken),
        jwtExpiry(tokens.refreshToken),
      );
      if (replaced) {
        const userObj = user.toObject();
        delete userObj.password;
        delete userObj.refreshToken;
        return { ...tokens, user: userObj };
      }
    }
    return this.generateAuthResponse(user);
  }

  async verifyOtp(verifyOtpDto: VerifyOtpDto) {
    const { phoneNumber, code } = verifyOtpDto;

    // Counted before the code is compared, so past the limit even the right
    // code is refused and a guess learns nothing.
    await this.limitOtpAttempts(otpAttemptsKey(phoneNumber));

    const storedOtp = await this.redisClient.get(phoneNumber);
    if (!storedOtp || storedOtp !== code) {
      throw new UnauthorizedException('Invalid or expired OTP');
    }

    // Check if user exists, if not create
    let user = await this.usersService.findByPhoneNumber(phoneNumber);
    if (!user) {
      user = await this.usersService.create({
        phoneNumber,
        name: DEFAULT_USER_NAME, // Default name until they update their profile
        isPhoneVerified: true,
      });
    } else if (!user.isPhoneVerified) {
      // If it exists but wasn't verified, verify it
      user.isPhoneVerified = true;
      await user.save();
    }

    // Clear the OTP and its attempt count
    await this.redisClient.del(phoneNumber, otpAttemptsKey(phoneNumber));

    return this.generateAuthResponse(user);
  }

  /**
   * POST /users/me/deletion/send-otp: texts a code to the account's own
   * number. 400 for a watch.
   */
  async sendAccountDeletionOtp(
    caller: PhoneChangeCaller,
  ): Promise<{ message: string }> {
    this.assertPhoneCanDeleteAccount(caller);
    const user = await this.usersService.findById(caller.userId);
    if (!user) throw new NotFoundException('User not found');
    await this.storeAndSendOtp(
      accountDeletionOtpKey(caller.userId),
      user.phoneNumber,
    );
    return { message: 'OTP sent successfully' };
  }

  /**
   * Checks an account-deletion code and uses it up. Tries are limited as for
   * a login code. A wrong or expired code is a 400, not a 401, as in
   * verifyPhoneChange.
   */
  async useAccountDeletionOtp(
    caller: PhoneChangeCaller,
    code: string,
  ): Promise<void> {
    this.assertPhoneCanDeleteAccount(caller);
    const attemptsKey = accountDeletionAttemptsKey(caller.userId);
    await this.limitOtpAttempts(attemptsKey);

    const key = accountDeletionOtpKey(caller.userId);
    const storedOtp = await this.redisClient.get(key);
    // Only the request that removes the code may use it, so two at the same
    // moment cannot both delete the account.
    if (
      !storedOtp ||
      storedOtp !== code ||
      (await this.redisClient.del(key)) !== 1
    ) {
      throw new BadRequestException('Invalid or expired OTP');
    }
    await this.redisClient.del(attemptsKey);
  }

  /** The watch has no SMS flow, and is often a child's. */
  assertPhoneCanDeleteAccount(caller: PhoneChangeCaller): void {
    if (caller.deviceType === 'watch') {
      throw new BadRequestException(
        'The account can only be deleted from the phone',
      );
    }
  }

  /**
   * Account deletion: signs the user out everywhere. Ends every phone and
   * watch session with its sockets (`sessionRevoked { reason:
   * 'account_deleted' }`) and deletes all push tokens. Safe to repeat.
   */
  async endAllAccess(userId: string): Promise<void> {
    const reason: SessionRevokedReason = 'account_deleted';
    const revoked = await this.authSessions!.revokeOtherPhoneSessions(
      userId,
      undefined,
      reason,
    );
    for (const sid of revoked) {
      this.wsSessions?.disconnectSession(sid, reason);
    }
    await this.revokeDeviceSession(userId, reason);
    await this.deviceTokens!.deleteAllTokensForUser(userId);
  }

  /** Counts one code try under [key]. 429 past the limit. */
  private async limitOtpAttempts(key: string): Promise<void> {
    if ((await this.countOtpAttempt(key)) > OTP_MAX_ATTEMPTS) {
      throw new HttpException(
        'Too many attempts. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Counts one code try under [key] and returns the count in the current
   * window. The expiry is set in the same MULTI as the count, so a counter
   * can never outlive its window and lock a number for good.
   */
  private async countOtpAttempt(key: string): Promise<number> {
    const results = await this.redisClient
      .multi()
      .set(key, 0, 'EX', OTP_ATTEMPT_WINDOW_SECONDS, 'NX')
      .incr(key)
      .exec();
    // exec() gives [error, reply] per command; INCR is the second. Without a
    // count, refuse: the limit must not open when Redis misbehaves.
    const reply = results?.[1];
    const count = reply?.[1];
    if (!reply || reply[0] || typeof count !== 'number') {
      throw reply?.[0] ?? new Error('Could not count the login code attempt');
    }
    return count;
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
    user: TokenUser,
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
        { expiresIn: accessTokenExpiresIn as JwtSignOptions['expiresIn'] },
      ),
      this.jwtService.signAsync(
        { ...payload, typ: 'refresh', jti: randomUUID() },
        { expiresIn: refreshTokenExpiresIn as JwtSignOptions['expiresIn'] },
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
    user: TokenUser,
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
  private async generateAuthResponse(user: TokenUser) {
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
        expiresIn: accessTokenExpiresIn as JwtSignOptions['expiresIn'],
      }),
      // 026 (F5): a refresh token must never work as a bearer access token.
      this.jwtService.signAsync(
        { ...payload, typ: 'refresh' },
        { expiresIn: refreshTokenExpiresIn as JwtSignOptions['expiresIn'] },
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

  private async createPhoneSession(user: TokenUser) {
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

/** The user fields token signing and auth responses read. */
interface TokenUser {
  _id: Types.ObjectId | string;
  phoneNumber?: string;
  name?: string;
  toObject(): Record<string, unknown>;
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
