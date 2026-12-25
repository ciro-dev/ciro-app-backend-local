import type { JwtService } from '@nestjs/jwt';
import type { Server, Socket } from 'socket.io';
import { wsSessionRoom } from './ws-sessions.service';

/** The user a socket authenticated as, set on `socket.data.user`. */
export interface WsUser {
  userId: string;
  phoneNumber: string;
}

interface WsAccessPayload {
  sub?: string;
  phoneNumber?: string;
  /** Set on refresh tokens, which must never open a socket (as in jwt.strategy.ts). */
  typ?: string;
  /** Session id on watch and phone session tokens. */
  sid?: string;
}

/**
 * Tells whether a session is still active. AuthSessionsRepository fits it;
 * declared here so src/common does not depend on the auth module.
 */
export interface WsSessionChecker {
  isActive(sessionId: string): Promise<boolean>;
  /** Whether the account is deleted or banned. Asked for tokens without a session. */
  isAccountClosed?(userId: string): Promise<boolean>;
}

/**
 * Messages sent to the client in `connect_error`. The app refreshes its access
 * token when the message contains one of these (socket_service.dart), so keep
 * them stable.
 */
export const WS_AUTH_EXPIRED = 'jwt expired';
export const WS_AUTH_UNAUTHORIZED = 'unauthorized';
/**
 * The session could not be checked (database error). Deliberately contains
 * neither of the messages above: the token may be fine, so the app should
 * retry the connection, not refresh or sign out.
 */
export const WS_AUTH_UNAVAILABLE = 'auth check unavailable';

const INSTALLED = Symbol('wsAuthInstalled');

/** Bearer header first, then `auth.token`, then `query.token`, as the gateways did before. */
export function extractWsToken(socket: Socket): string | undefined {
  const header = socket.handshake.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice('Bearer '.length);
  const authToken: unknown = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken) return authToken;
  const queryToken = socket.handshake.query.token;
  return typeof queryToken === 'string' && queryToken ? queryToken : undefined;
}

/**
 * Verifies the access token during the Socket.IO handshake. A rejected socket
 * never connects, and the client receives `connect_error` with
 * WS_AUTH_EXPIRED or WS_AUTH_UNAUTHORIZED, instead of being dropped with the
 * generic "io server disconnect" reason, which socket.io clients do not retry.
 *
 * With [sessions], a token that carries a session id (watch or phone) is
 * refused once that session is revoked (logout, watch unlink), as
 * JwtStrategy does for HTTP. A revoked session gets WS_AUTH_UNAUTHORIZED; the
 * app's refresh then fails with "Refresh token revoked" and it signs out.
 */
export function createWsAuthMiddleware(
  jwtService: JwtService,
  sessions?: WsSessionChecker,
) {
  return async (socket: Socket, next: (err?: Error) => void) => {
    const token = extractWsToken(socket);
    if (!token) return next(new Error(WS_AUTH_UNAUTHORIZED));

    let payload: WsAccessPayload;
    try {
      payload = await jwtService.verifyAsync<WsAccessPayload>(token);
    } catch (err) {
      const expired = (err as Error)?.name === 'TokenExpiredError';
      return next(new Error(expired ? WS_AUTH_EXPIRED : WS_AUTH_UNAUTHORIZED));
    }

    if (!payload.sub || payload.typ === 'refresh') {
      return next(new Error(WS_AUTH_UNAUTHORIZED));
    }

    if (sessions) {
      let active: boolean;
      try {
        // A token without a session outlives every revoke, so a deleted or
        // banned account is looked up instead (as in jwt.strategy.ts).
        active = payload.sid
          ? await sessions.isActive(payload.sid)
          : (await sessions.isAccountClosed?.(payload.sub)) !== true;
      } catch {
        return next(new Error(WS_AUTH_UNAVAILABLE));
      }
      if (!active) return next(new Error(WS_AUTH_UNAUTHORIZED));
    }

    const user: WsUser = {
      userId: payload.sub,
      phoneNumber: payload.phoneNumber ?? '',
    };
    (socket.data as { user?: WsUser }).user = user;
    // Lets logout reach this socket (WsSessionsService.disconnectSession).
    if (payload.sid) void socket.join(wsSessionRoom(payload.sid));
    next();
  };
}

/**
 * Installs the middleware once per server. Every gateway on the shared default
 * namespace calls this from `afterInit`, so whichever modules a process (or an
 * e2e suite) loads, sockets are authenticated exactly once.
 */
export function installWsAuth(
  server: Server,
  jwtService: JwtService,
  sessions?: WsSessionChecker,
): void {
  const flagged = server as Server & { [INSTALLED]?: boolean };
  if (flagged[INSTALLED]) return;
  flagged[INSTALLED] = true;
  const authenticate = createWsAuthMiddleware(jwtService, sessions);
  server.use((socket, next) => {
    void authenticate(socket, next);
  });
}

/** The user the middleware attached, or undefined for an unauthenticated socket. */
export function getWsUser(socket: Socket): WsUser | undefined {
  return (socket.data as { user?: WsUser } | undefined)?.user;
}
