import { Injectable, Logger } from '@nestjs/common';
import type { Server } from 'socket.io';

/** Socket.IO room holding every socket opened with tokens of one session. */
export function wsSessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}

/** Sent to a session's sockets just before the server disconnects them. */
export const WS_SESSION_REVOKED_EVENT = 'sessionRevoked';

/**
 * Ends the open sockets of a revoked session. AuthModule provides it, so
 * AuthService can use it without importing ChatModule (which imports
 * AuthModule). The gateways attach the Socket.IO server in `afterInit`.
 * Through the Redis adapter it reaches sockets on every instance.
 */
@Injectable()
export class WsSessionsService {
  private readonly logger = new Logger(WsSessionsService.name);
  private server?: Server;

  /** Both gateways share the default namespace; the first one wins. */
  attach(server: Server): void {
    this.server ??= server;
  }

  /**
   * Tells the session's sockets why (`sessionRevoked { reason }`), then
   * disconnects them. The client gets the "io server disconnect" reason and
   * does not reconnect by itself. Never throws: the logout has already
   * happened, and the handshake refuses the session's tokens from now on.
   */
  disconnectSession(sessionId: string, reason: string): void {
    if (!this.server) return; // No gateway in this process (some tests).
    try {
      const room = wsSessionRoom(sessionId);
      this.server.to(room).emit(WS_SESSION_REVOKED_EVENT, { reason });
      this.server.in(room).disconnectSockets(true);
    } catch (err) {
      this.logger.warn(
        `disconnectSession(${sessionId}) failed: ${(err as Error).message}`,
      );
    }
  }
}
