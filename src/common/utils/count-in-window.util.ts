import type Redis from 'ioredis';

/**
 * Adds [by] to the counter at [key] and returns the count in the current window
 * of [seconds]. The expiry is set in the same MULTI as the count, so a counter
 * can never outlive its window and lock someone out for good.
 */
export async function countInWindow(
  redis: Redis,
  key: string,
  seconds: number,
  by = 1,
): Promise<number> {
  const results = await redis
    .multi()
    .set(key, 0, 'EX', seconds, 'NX')
    .incrby(key, by)
    .exec();
  // exec() gives [error, reply] per command; INCRBY is the second. Without a
  // count, refuse: a limit must not open when Redis misbehaves.
  const reply = results?.[1];
  const count = reply?.[1];
  if (!reply || reply[0] || typeof count !== 'number') {
    throw reply?.[0] ?? new Error('Redis gave no count');
  }
  return count;
}

/** Takes back one [countInWindow]. */
export async function uncountInWindow(
  redis: Redis,
  key: string,
  seconds: number,
): Promise<void> {
  // SET as above: the window may have ended, and DECR alone would then create
  // a counter that never expires.
  await redis.multi().set(key, 0, 'EX', seconds, 'NX').decr(key).exec();
}
