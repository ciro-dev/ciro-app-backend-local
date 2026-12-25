import { HttpException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { AdminKeyGuard } from './admin-key.guard';

/** Enough of Redis for a counter with `get` and MULTI SET NX, INCRBY. */
function fakeRedis(): Redis {
  const counts = new Map<string, number>();
  const redis = {
    get: (key: string) => Promise.resolve(counts.get(key) ?? null),
    multi: () => ({
      set: () => ({
        incrby: (key: string, by: number) => ({
          exec: () => {
            counts.set(key, (counts.get(key) ?? 0) + by);
            return Promise.resolve([
              [null, 'OK'],
              [null, counts.get(key)],
            ]);
          },
        }),
      }),
    }),
  };
  return redis as unknown as Redis;
}

describe('AdminKeyGuard (FR-071, v4)', () => {
  const guardWithKey = (value: string | undefined) =>
    new AdminKeyGuard(
      { get: () => value } as unknown as ConfigService,
      fakeRedis(),
    );
  const request = (key: string | undefined, ip = '10.0.0.1') =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ ip, headers: { 'x-admin-key': key } }),
      }),
    }) as unknown as ExecutionContext;

  it.each([undefined, ''])(
    'fails closed when ADMIN_API_KEY is %j',
    async (value) => {
      const guard = guardWithKey(value);
      for (const key of ['anything', '', undefined]) {
        await expect(guard.canActivate(request(key))).rejects.toThrow(
          UnauthorizedException,
        );
      }
    },
  );

  it.each([undefined, '', 'wrong', 'secre', 'secret1'])(
    'rejects %j as x-admin-key',
    async (key) => {
      await expect(
        guardWithKey('secret').canActivate(request(key)),
      ).rejects.toThrow(UnauthorizedException);
    },
  );

  it('allows the request through when the header matches', async () => {
    await expect(
      guardWithKey('secret').canActivate(request('secret')),
    ).resolves.toBe(true);
  });

  it('makes an address that guesses wait, also with the right key', async () => {
    const guard = guardWithKey('secret');
    for (let i = 0; i < 10; i++) {
      await expect(guard.canActivate(request(`guess-${i}`))).rejects.toThrow(
        UnauthorizedException,
      );
    }

    const blocked = guard.canActivate(request('secret'));
    await expect(blocked).rejects.toThrow(HttpException);
    await expect(blocked).rejects.toMatchObject({ status: 429 });
    await expect(
      guard.canActivate(request('secret', '10.0.0.2')),
    ).resolves.toBe(true);
  });
});
