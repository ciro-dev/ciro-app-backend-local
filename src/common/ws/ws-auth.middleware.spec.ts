import { JwtService } from '@nestjs/jwt';
import type { Server, Socket } from 'socket.io';
import {
  WS_AUTH_EXPIRED,
  WS_AUTH_UNAUTHORIZED,
  WS_AUTH_UNAVAILABLE,
  createWsAuthMiddleware,
  extractWsToken,
  getWsUser,
  installWsAuth,
} from './ws-auth.middleware';

describe('ws-auth middleware', () => {
  const jwt = new JwtService({ secret: 'test-secret' });
  const middleware = createWsAuthMiddleware(jwt);

  function socketWith(
    handshake: Partial<{
      headers: Record<string, string>;
      auth: Record<string, unknown>;
      query: Record<string, string>;
    }> = {},
  ): Socket {
    return {
      handshake: { headers: {}, auth: {}, query: {}, ...handshake },
      data: {},
      join: jest.fn(),
    } as unknown as Socket;
  }

  async function run(socket: Socket): Promise<Error | undefined> {
    let result: Error | undefined;
    await middleware(socket, (err?: Error) => {
      result = err;
    });
    return result;
  }

  it('accepts a valid access token and attaches the user', async () => {
    const token = await jwt.signAsync({ sub: 'u1', phoneNumber: '+1' });
    const socket = socketWith({ auth: { token } });

    expect(await run(socket)).toBeUndefined();
    expect(getWsUser(socket)).toEqual({ userId: 'u1', phoneNumber: '+1' });
  });

  it('rejects an expired token with "jwt expired", so the app refreshes', async () => {
    const token = await jwt.signAsync(
      { sub: 'u1', phoneNumber: '+1' },
      { expiresIn: -10 },
    );
    const err = await run(socketWith({ auth: { token } }));

    expect(err?.message).toBe(WS_AUTH_EXPIRED);
  });

  it('rejects a refresh token used to open a socket', async () => {
    const token = await jwt.signAsync({
      sub: 'u1',
      phoneNumber: '+1',
      typ: 'refresh',
    });
    const socket = socketWith({ auth: { token } });

    expect((await run(socket))?.message).toBe(WS_AUTH_UNAUTHORIZED);
    expect(getWsUser(socket)).toBeUndefined();
  });

  it('rejects a missing token', async () => {
    expect((await run(socketWith()))?.message).toBe(WS_AUTH_UNAUTHORIZED);
  });

  it('rejects a token signed with another secret', async () => {
    const token = await new JwtService({ secret: 'other' }).signAsync({
      sub: 'u1',
    });
    expect((await run(socketWith({ auth: { token } })))?.message).toBe(
      WS_AUTH_UNAUTHORIZED,
    );
  });

  describe('revoked sessions', () => {
    const withSessions = (isActive: jest.Mock) =>
      createWsAuthMiddleware(jwt, { isActive });

    async function runWith(
      mw: ReturnType<typeof createWsAuthMiddleware>,
      socket: Socket,
    ): Promise<Error | undefined> {
      let result: Error | undefined;
      await mw(socket, (err?: Error) => {
        result = err;
      });
      return result;
    }

    it('accepts a session token while its session is active', async () => {
      const isActive = jest.fn().mockResolvedValue(true);
      const token = await jwt.signAsync({
        sub: 'u1',
        phoneNumber: '+1',
        sid: 's1',
        dev: 'phone',
      });
      const socket = socketWith({ auth: { token } });

      expect(await runWith(withSessions(isActive), socket)).toBeUndefined();
      expect(isActive).toHaveBeenCalledWith('s1');
      expect(getWsUser(socket)).toEqual({ userId: 'u1', phoneNumber: '+1' });
      // So that logout can find and disconnect it.

      expect(socket.join).toHaveBeenCalledWith('session:s1');
    });

    it('refuses a token whose session was revoked (logout, watch unlink)', async () => {
      const isActive = jest.fn().mockResolvedValue(false);
      const token = await jwt.signAsync({ sub: 'u1', sid: 's1' });
      const socket = socketWith({ auth: { token } });

      expect((await runWith(withSessions(isActive), socket))?.message).toBe(
        WS_AUTH_UNAUTHORIZED,
      );
      expect(getWsUser(socket)).toBeUndefined();

      expect(socket.join).not.toHaveBeenCalled();
    });

    it('does not look up tokens without a session id, nor join a session room', async () => {
      const isActive = jest.fn();
      const token = await jwt.signAsync({ sub: 'u1' });
      const socket = socketWith({ auth: { token } });

      expect(await runWith(withSessions(isActive), socket)).toBeUndefined();
      expect(isActive).not.toHaveBeenCalled();

      expect(socket.join).not.toHaveBeenCalled();
    });

    it('refuses a token without a session id once the account is deleted', async () => {
      const isAccountClosed = jest.fn().mockResolvedValue(true);
      const token = await jwt.signAsync({ sub: 'u1' });
      const mw = createWsAuthMiddleware(jwt, {
        isActive: jest.fn(),
        isAccountClosed,
      });

      expect(
        (await runWith(mw, socketWith({ auth: { token } })))?.message,
      ).toBe(WS_AUTH_UNAUTHORIZED);
      expect(isAccountClosed).toHaveBeenCalledWith('u1');
    });

    it('a failed lookup is neither "jwt expired" nor "unauthorized", so the app retries instead of signing out', async () => {
      const isActive = jest.fn().mockRejectedValue(new Error('db down'));
      const token = await jwt.signAsync({ sub: 'u1', sid: 's1' });

      const err = await runWith(
        withSessions(isActive),
        socketWith({ auth: { token } }),
      );
      expect(err?.message).toBe(WS_AUTH_UNAVAILABLE);
      expect(err?.message).not.toContain(WS_AUTH_UNAUTHORIZED);
      expect(err?.message).not.toContain(WS_AUTH_EXPIRED);
      expect(err?.message).not.toContain('401');
    });

    it('installWsAuth passes the checker to the middleware', async () => {
      const isActive = jest.fn().mockResolvedValue(false);
      let installed:
        | ((socket: Socket, next: (err?: Error) => void) => void)
        | undefined;
      const server = {
        use: (fn: typeof installed) => {
          installed = fn;
        },
      } as unknown as Server;
      installWsAuth(server, jwt, { isActive });

      const token = await jwt.signAsync({ sub: 'u1', sid: 's1' });
      const err = await new Promise<Error | undefined>((resolve) =>
        installed!(socketWith({ auth: { token } }), resolve),
      );
      expect(err?.message).toBe(WS_AUTH_UNAUTHORIZED);
    });
  });

  describe('extractWsToken', () => {
    it('prefers the Bearer header, then auth.token, then query.token', () => {
      expect(
        extractWsToken(
          socketWith({
            headers: { authorization: 'Bearer h' },
            auth: { token: 'a' },
            query: { token: 'q' },
          }),
        ),
      ).toBe('h');
      expect(
        extractWsToken(
          socketWith({ auth: { token: 'a' }, query: { token: 'q' } }),
        ),
      ).toBe('a');
      expect(extractWsToken(socketWith({ query: { token: 'q' } }))).toBe('q');
    });
  });

  describe('installWsAuth', () => {
    it('registers the middleware only once per server', () => {
      const use = jest.fn();
      const server = { use } as unknown as Server;

      installWsAuth(server, jwt);
      installWsAuth(server, jwt);

      expect(use).toHaveBeenCalledTimes(1);
    });
  });
});
