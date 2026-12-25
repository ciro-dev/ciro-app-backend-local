import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import Redis from 'ioredis';

@Injectable()
export class RedisThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl);
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ) {
    const counterKey = `throttle:${throttlerName}:${key}`;
    const blockKey = `throttle:${throttlerName}:${key}:block`;

    const blockTtlMs = await this.redis.pttl(blockKey);
    if (blockTtlMs > 0) {
      const blockSeconds = Math.ceil(blockTtlMs / 1000);
      return {
        totalHits: limit + 1,
        timeToExpire: blockSeconds,
        isBlocked: true,
        timeToBlockExpire: blockSeconds,
      };
    }

    const totalHits = await this.redis.incr(counterKey);
    let ttlRemainingMs = await this.redis.pttl(counterKey);
    // No expiry: a new counter, or one whose first request was cut off here.
    // Without the check such a counter would block its caller for good.
    if (ttlRemainingMs < 0) {
      await this.redis.pexpire(counterKey, ttl);
      ttlRemainingMs = ttl;
    }
    const timeToExpire = Math.ceil(ttlRemainingMs / 1000);

    if (totalHits > limit) {
      await this.redis.set(blockKey, '1', 'PX', blockDuration);
      return {
        totalHits,
        timeToExpire,
        isBlocked: true,
        timeToBlockExpire: Math.ceil(blockDuration / 1000),
      };
    }

    return {
      totalHits,
      timeToExpire,
      isBlocked: false,
      timeToBlockExpire: 0,
    };
  }

  async onApplicationShutdown() {
    await this.redis.quit();
  }
}
