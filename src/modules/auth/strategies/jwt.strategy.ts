import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthSessionsRepository } from '../auth-sessions.repository';

export interface JwtPayload {
  sub: string;
  phoneNumber: string;
  /** 026 (F5): set on refresh tokens, which must never be accepted as bearer tokens. */
  typ?: string;
  /** 026: device session id (watch, or phone since Run 7). */
  sid?: string;
  /** Set to 'phone' on phone-session tokens; absent on watch tokens. */
  dev?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    // Optional: some test setups build the strategy with only a ConfigService.
    @Optional() private authSessions?: AuthSessionsRepository,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET') || 'default-secret',
    });
  }

  async validate(payload: JwtPayload) {
    if (!payload.sub || payload.typ === 'refresh') {
      throw new UnauthorizedException();
    }
    // A session token (watch or phone) dies the moment its session is revoked
    // (watch unlink, POST /auth/logout), not 15 minutes later.
    if (
      payload.sid &&
      this.authSessions &&
      !(await this.authSessions.isActive(payload.sid))
    ) {
      throw new UnauthorizedException();
    }
    // A token without a session outlives every revoke, so a deleted account
    // is looked up instead.
    if (
      !payload.sid &&
      (await this.authSessions?.isUserDeleted(payload.sub)) === true
    ) {
      throw new UnauthorizedException();
    }
    return {
      userId: payload.sub,
      phoneNumber: payload.phoneNumber,
      // Session tokens only. Phone-number change keeps this session and ends
      // the user's other phone sessions; a watch may not change the number.
      ...(payload.sid
        ? {
            sessionId: payload.sid,
            deviceType: payload.dev === 'phone' ? 'phone' : 'watch',
          }
        : {}),
    };
  }
}
