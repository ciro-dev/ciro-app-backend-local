import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import type Redis from 'ioredis';
import { countInWindow } from '../utils/count-in-window.util';

/** An address that sent this many wrong keys must wait. */
const MAX_WRONG_KEYS = 10;
const WINDOW_SECONDS = 15 * 60;

/**
 * Guards operator-only routes via a static `x-admin-key` header: the reels
 * moderation endpoints (021 v4, FR-071), and since 026 the `/dev/*` simulator
 * routes (together with JwtAuthGuard + NonProductionGuard) and
 * `/admin/ledger/*`. Fails closed: an unset/empty `ADMIN_API_KEY` locks the
 * endpoint out for everyone rather than defaulting open.
 */
@Injectable()
export class AdminKeyGuard implements CanActivate {
  constructor(
    private readonly configService: ConfigService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const expected = this.configService.get<string>('ADMIN_API_KEY');
    if (!expected) {
      throw new UnauthorizedException('Admin API is not configured');
    }
    const request = context.switchToHttp().getRequest<Request>();
    const provided = request.headers['x-admin-key'];
    if (!provided) throw new UnauthorizedException('Invalid admin key');

    const wrongKeys = `admin-key:wrong:${request.ip}`;
    // Before the key is compared: an address that is guessing must not learn
    // that it found the right one.
    if (Number(await this.redis.get(wrongKeys)) >= MAX_WRONG_KEYS) {
      throw new HttpException(
        'Too many wrong admin keys. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!isSameText(String(provided), expected)) {
      await countInWindow(this.redis, wrongKeys, WINDOW_SECONDS);
      throw new UnauthorizedException('Invalid admin key');
    }
    return true;
  }
}

/** Takes the same time for every wrong text, so the time gives no hint. */
function isSameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}
