import type { Redis } from 'ioredis';
import { PresenceService } from './presence.service';

/** A minimal Redis stand-in: real set semantics behind multi()/exec(). */
function makeRedis() {
  const sets = new Map<string, Set<string>>();
  const expire = jest.fn();
  const setOf = (key: string) => {
    const set = sets.get(key) ?? new Set<string>();
    sets.set(key, set);
    return set;
  };

  const multi = () => {
    const ops: (() => number)[] = [];
    const chain = {
      sadd: (key: string, member: string) => {
        ops.push(() => {
          const set = setOf(key);
          const before = set.size;
          set.add(member);
          return set.size - before;
        });
        return chain;
      },
      srem: (key: string, member: string) => {
        ops.push(() => (setOf(key).delete(member) ? 1 : 0));
        return chain;
      },
      expire: (key: string, seconds: number) => {
        ops.push(() => {
          expire(key, seconds);
          return 1;
        });
        return chain;
      },
      scard: (key: string) => {
        ops.push(() => setOf(key).size);
        return chain;
      },
      exec: () => Promise.resolve(ops.map((op) => [null, op()])),
    };
    return chain;
  };

  const redis = {
    multi,
    scard: (key: string) => Promise.resolve(setOf(key).size),
  } as unknown as Redis;
  return { redis, expire };
}

describe('PresenceService', () => {
  let service: PresenceService;
  let expire: jest.Mock;

  beforeEach(() => {
    const fake = makeRedis();
    service = new PresenceService(fake.redis);
    expire = fake.expire;
  });

  it('reports the first socket, and only the first', async () => {
    expect(await service.connect('u1', 's1')).toBe(true);
    expect(await service.connect('u1', 's2')).toBe(false);
    expect(await service.count('u1')).toBe(2);
  });

  it('refreshes the key expiry on every connect', async () => {
    await service.connect('u1', 's1');
    await service.connect('u1', 's2');

    expect(expire).toHaveBeenCalledTimes(2);
    expect(expire).toHaveBeenCalledWith(
      'presence:sockets:u1',
      PresenceService.PRESENCE_TTL_SECONDS,
    );
  });

  it('returns the sockets still open after a disconnect', async () => {
    await service.connect('u1', 's1');
    await service.connect('u1', 's2');

    expect(await service.disconnect('u1', 's1')).toBe(1);
    expect(await service.disconnect('u1', 's2')).toBe(0);
  });

  it('counts the same socket once even if registered twice', async () => {
    await service.connect('u1', 's1');
    await service.connect('u1', 's1');

    expect(await service.count('u1')).toBe(1);
  });

  it('keeps users separate', async () => {
    await service.connect('u1', 's1');
    await service.connect('u2', 's2');

    expect(await service.disconnect('u1', 's1')).toBe(0);
    expect(await service.count('u2')).toBe(1);
  });
});
