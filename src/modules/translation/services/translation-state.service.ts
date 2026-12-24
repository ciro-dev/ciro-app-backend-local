import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

/** TTL for the `xlation:owner:*` lock; refreshed periodically while a pipeline is active. */
const OWNER_LOCK_TTL_SECONDS = 60;

/** Outlives any session that a stopped server left, until it is settled. */
const USED_SECONDS_TTL_SECONDS = 60 * 60;

/**
 * Takes seconds for one session, if the balance (ARGV[1]) covers them after
 * what all sessions of the user took. One script, so two sessions can't take
 * the same second.
 */
const TAKE_SECONDS_SCRIPT = `
local left = tonumber(ARGV[1])
for _, used in ipairs(redis.call('HVALS', KEYS[1])) do left = left - used end
left = math.max(0, left)
local taken = math.min(left, tonumber(ARGV[3]))
if taken > 0 then
  redis.call('HINCRBY', KEYS[1], ARGV[2], taken)
  redis.call('EXPIRE', KEYS[1], ARGV[4])
end
return {taken, left - taken}
`;

/**
 * Redis-backed authoritative runtime state for the translation feature
 * (data-model.md §2). Mirrors the existing `screenshare:active:*` `SET NX`
 * lock pattern from `ChatGateway` for `xlation:owner:*`.
 */
@Injectable()
export class TranslationStateService {
  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  private subsKey(roomId: string, speakerId: string): string {
    return `xlation:subs:${roomId}:${speakerId}`;
  }

  private ownerKey(roomId: string, speakerId: string): string {
    return `xlation:owner:${roomId}:${speakerId}`;
  }

  private usedSecondsKey(userId: string): string {
    return `xlation:used:${userId}`;
  }

  // --- Subscription intent (xlation:subs:{room}:{speaker}) ---

  /** Adds/updates a listener's subscription intent; returns the new refcount. */
  async addSubscriber(
    roomId: string,
    speakerId: string,
    listenerId: string,
    targetLanguage: string,
  ): Promise<number> {
    await this.redis.hset(
      this.subsKey(roomId, speakerId),
      listenerId,
      targetLanguage,
    );
    return this.getRefCount(roomId, speakerId);
  }

  /** Removes a listener's subscription intent; returns the new refcount. */
  async removeSubscriber(
    roomId: string,
    speakerId: string,
    listenerId: string,
  ): Promise<number> {
    await this.redis.hdel(this.subsKey(roomId, speakerId), listenerId);
    return this.getRefCount(roomId, speakerId);
  }

  /** Refcount for a (room, speaker) pipeline = number of distinct subscribers. */
  async getRefCount(roomId: string, speakerId: string): Promise<number> {
    return this.redis.hlen(this.subsKey(roomId, speakerId));
  }

  /** All current `listenerId -> targetLanguage` subscriptions for a (room, speaker). */
  async getSubscribers(
    roomId: string,
    speakerId: string,
  ): Promise<Record<string, string>> {
    return this.redis.hgetall(this.subsKey(roomId, speakerId));
  }

  async deleteSubscriptions(roomId: string, speakerId: string): Promise<void> {
    await this.redis.del(this.subsKey(roomId, speakerId));
  }

  // --- Pipeline ownership lock (xlation:owner:{room}:{speaker}) ---

  /** Acquires the pipeline ownership lock via `SET NX`, mirroring `screenshare:active:*`. */
  async acquireOwnership(
    roomId: string,
    speakerId: string,
    instanceId: string,
    ttlSeconds = OWNER_LOCK_TTL_SECONDS,
  ): Promise<boolean> {
    const result = await this.redis.set(
      this.ownerKey(roomId, speakerId),
      instanceId,
      'EX',
      ttlSeconds,
      'NX',
    );
    return result === 'OK';
  }

  /** Refreshes the ownership lock TTL while the pipeline remains active. */
  async refreshOwnership(
    roomId: string,
    speakerId: string,
    ttlSeconds = OWNER_LOCK_TTL_SECONDS,
  ): Promise<void> {
    await this.redis.expire(this.ownerKey(roomId, speakerId), ttlSeconds);
  }

  async getOwner(roomId: string, speakerId: string): Promise<string | null> {
    return this.redis.get(this.ownerKey(roomId, speakerId));
  }

  /** Releases the ownership lock only if still held by this instance. */
  async releaseOwnership(
    roomId: string,
    speakerId: string,
    instanceId: string,
  ): Promise<void> {
    const current = await this.redis.get(this.ownerKey(roomId, speakerId));
    if (current === instanceId) {
      await this.redis.del(this.ownerKey(roomId, speakerId));
    }
  }

  // --- Live usage, shared by all sessions of a user (xlation:used:{user}) ---

  /**
   * Takes up to `seconds` of `balanceSeconds` for a session, and returns what
   * it got and what the user has left.
   */
  async takeSeconds(
    userId: string,
    sessionId: string,
    seconds: number,
    balanceSeconds: number,
  ): Promise<{ taken: number; remaining: number }> {
    const [taken, remaining] = (await this.redis.eval(
      TAKE_SECONDS_SCRIPT,
      1,
      this.usedSecondsKey(userId),
      balanceSeconds,
      sessionId,
      seconds,
      USED_SECONDS_TTL_SECONDS,
    )) as [number, number];
    return { taken, remaining };
  }

  /** Seconds that running sessions took and the balance does not show yet. */
  async getUsedSeconds(userId: string): Promise<number> {
    const used = await this.redis.hvals(this.usedSecondsKey(userId));
    return used.reduce((sum, seconds) => sum + Number(seconds), 0);
  }

  async releaseSeconds(userId: string, sessionId: string): Promise<void> {
    await this.redis.hdel(this.usedSecondsKey(userId), sessionId);
  }
}
