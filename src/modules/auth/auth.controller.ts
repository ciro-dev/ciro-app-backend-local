import {
  Controller,
  Post,
  Delete,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDeviceTokenDto } from './dto/register-device-token.dto';
import { CreateDeviceSessionDto } from './dto/create-device-session.dto';
import { LogoutDto } from './dto/logout.dto';
import {
  SendPhoneChangeOtpDto,
  VerifyPhoneChangeDto,
} from './dto/change-phone.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { DeviceTokensRepository } from '../notifications/device-tokens.repository';
import type { AuthedRequest } from '../../common/types/authed-request';

/**
 * Limits per IP address, for the routes that need no login. Many people can
 * share one address (mobile networks, offices), so these are wide. The strict
 * limits are per phone number: SmsLimits for codes that are sent, AuthService
 * for codes that are tried.
 */
const HOUR = 60 * 60_000;
const perAddress = (limit: number, ttl: number) => ({
  // After a minute the window is checked again, instead of a full new window.
  default: { limit, ttl, blockDuration: 60_000 },
});

/**
 * 10 requests a minute per user and route: limits SMS cost and code guessing.
 * Counts by user, not by IP, so users behind one proxy do not share the limit.
 * JwtAuthGuard must run before ThrottlerGuard, as it sets `req.user`.
 */
const PHONE_CHANGE_LIMIT = {
  default: {
    limit: 10,
    ttl: 60_000,
    getTracker: (req: Record<string, any>) =>
      (req as AuthedRequest).user.userId,
  },
};

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly deviceTokensRepository: DeviceTokensRepository,
  ) {}

  @UseGuards(ThrottlerGuard)
  @Throttle(perAddress(30, HOUR))
  @HttpCode(HttpStatus.OK)
  @Post('send-otp')
  async sendOtp(@Body() sendOtpDto: SendOtpDto) {
    return this.authService.sendOtp(sendOtpDto);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle(perAddress(60, HOUR))
  @HttpCode(HttpStatus.OK)
  @Post('verify-otp')
  async verifyOtp(@Body() verifyOtpDto: VerifyOtpDto) {
    return this.authService.verifyOtp(verifyOtpDto);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle(perAddress(100, 60_000))
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  async refresh(@Body() refreshTokenDto: RefreshTokenDto) {
    return this.authService.refreshTokens(refreshTokenDto);
  }

  /**
   * POST /auth/logout: signs this phone out. Authenticated by the phone's
   * refresh token, not the access token, so it works after the access token
   * has expired. The other phones and the watch stay signed in. Pass
   * `deviceToken` to stop pushes to this phone, and on an iPhone `voipToken`
   * to stop calls. Idempotent: 204.
   */
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  async logout(@Body() dto: LogoutDto) {
    await this.authService.logout(
      dto.refreshToken,
      dto.deviceToken,
      dto.voipToken,
    );
  }

  /** Texts a code to the new number. See AuthService.sendPhoneChangeOtp. */
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle(PHONE_CHANGE_LIMIT)
  @HttpCode(HttpStatus.OK)
  @Post('change-phone/send-otp')
  async sendPhoneChangeOtp(
    @Request() req: AuthedRequest,
    @Body() dto: SendPhoneChangeOtpDto,
  ) {
    return this.authService.sendPhoneChangeOtp(req.user, dto.newPhoneNumber);
  }

  /**
   * Moves the account to the new number and returns new tokens for this
   * phone. See AuthService.verifyPhoneChange.
   */
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle(PHONE_CHANGE_LIMIT)
  @HttpCode(HttpStatus.OK)
  @Post('change-phone/verify')
  async verifyPhoneChange(
    @Request() req: AuthedRequest,
    @Body() dto: VerifyPhoneChangeDto,
  ) {
    return this.authService.verifyPhoneChange(
      req.user,
      dto.newPhoneNumber,
      dto.code,
      dto.deviceToken,
      dto.voipToken,
    );
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('device-token')
  async registerDeviceToken(
    @Request() req: AuthedRequest,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    await this.deviceTokensRepository.upsertToken(
      req.user.userId,
      dto.token,
      dto.platform,
      dto.locale ?? 'ar',
    );
  }

  /** 026 (R8): the iPhone mints the watch's own session for the linked child. */
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Post('device-sessions')
  async createDeviceSession(
    @Request() req: AuthedRequest,
    @Body() dto: CreateDeviceSessionDto,
  ) {
    void dto; // `deviceType` is validated (only 'watch'); the session is always the watch's
    return this.authService.createDeviceSession(req.user.userId);
  }

  /** Idempotent; also removes the user's watch push tokens. */
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('device-sessions/watch')
  async revokeWatchSession(@Request() req: AuthedRequest) {
    await this.authService.revokeDeviceSession(req.user.userId, 'logout');
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('device-token')
  async unregisterDeviceTokens(@Request() req: AuthedRequest) {
    await this.deviceTokensRepository.deleteAllTokensForUser(req.user.userId);
  }
}
