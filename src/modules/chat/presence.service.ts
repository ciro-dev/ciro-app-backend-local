import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

/**
 * Run 5: counts each user's open sockets in Redis, so presence is right with
 * several devices and several server instances. A user is online while the
 * set `presence:sockets:{userId}` is not empty.
 *
 * Known limit: if an instance crashes, its socket ids stay in the set until
 * the key expires (PRESENCE_TTL_SECONDS, refreshed on every connect), so the
 * user can show online for too long after a crash.
 */
@Injectable()
export class PresenceService {
  static readonly PRESENCE_TTL_SECONDS = 24 * 60 * 60;

  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  private key(userId: string): string {
    return `presence:sockets:${userId}`;
  }

  /** Records the socket. Returns true when it is the user's only open socket. */
  async connect(userId: string, socketId: string): Promise<boolean> {
    const key = this.key(userId);
    const results = await this.redis
      .multi()
      .sadd(key, socketId)
      .expire(key, PresenceService.PRESENCE_TTL_SECONDS)
      .scard(key)
      .exec();
    // exec() gives [error, reply] per command; SCARD is the third.
    return Number(results?.[2]?.[1] ?? 0) === 1;
  }

  /** Forgets the socket. Returns how many sockets the user still has open. */
  async disconnect(userId: string, socketId: string): Promise<number> {
    const key = this.key(userId);
    const results = await this.redis
      .multi()
      .srem(key, socketId)
      .scard(key)
      .exec();
    return Number(results?.[1]?.[1] ?? 0);
  }

  /** How many sockets the user has open, on any instance. */
  async count(userId: string): Promise<number> {
    return this.redis.scard(this.key(userId));
  }
}
