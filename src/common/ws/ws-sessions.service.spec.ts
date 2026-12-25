import type { Server } from 'socket.io';
import {
  WS_SESSION_REVOKED_EVENT,
  WsSessionsService,
  wsSessionRoom,
} from './ws-sessions.service';

function makeServer() {
  const emit = jest.fn();
  const disconnectSockets = jest.fn();
  const server = {
    to: jest.fn(() => ({ emit })),
    in: jest.fn(() => ({ disconnectSockets })),
  };
  return { server, emit, disconnectSockets };
}

describe('WsSessionsService', () => {
  it('tells the session’s sockets why, then disconnects them', () => {
    const { server, emit, disconnectSockets } = makeServer();
    const service = new WsSessionsService();
    service.attach(server as unknown as Server);

    service.disconnectSession('s1', 'logout');

    expect(server.to).toHaveBeenCalledWith('session:s1');
    expect(emit).toHaveBeenCalledWith(WS_SESSION_REVOKED_EVENT, {
      reason: 'logout',
    });
    expect(server.in).toHaveBeenCalledWith('session:s1');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
    expect(emit.mock.invocationCallOrder[0]).toBeLessThan(
      disconnectSockets.mock.invocationCallOrder[0],
    );
  });

  it('reaches every socket of a user, with or without a session', () => {
    const { server, emit, disconnectSockets } = makeServer();
    const service = new WsSessionsService();
    service.attach(server as unknown as Server);

    service.disconnectUser('u1', 'banned');

    expect(server.to).toHaveBeenCalledWith('user:u1');
    expect(emit).toHaveBeenCalledWith(WS_SESSION_REVOKED_EVENT, {
      reason: 'banned',
    });
    expect(server.in).toHaveBeenCalledWith('user:u1');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('keeps the first server attached (both gateways share one)', () => {
    const first = makeServer();
    const second = makeServer();
    const service = new WsSessionsService();
    service.attach(first.server as unknown as Server);
    service.attach(second.server as unknown as Server);

    service.disconnectSession('s1', 'logout');

    expect(first.disconnectSockets).toHaveBeenCalled();
    expect(second.disconnectSockets).not.toHaveBeenCalled();
  });

  it('does nothing without a server, and never throws', () => {
    const service = new WsSessionsService();
    expect(() => service.disconnectSession('s1', 'logout')).not.toThrow();

    const broken = {
      to: () => {
        throw new Error('adapter down');
      },
    };
    service.attach(broken as unknown as Server);
    expect(() => service.disconnectSession('s1', 'logout')).not.toThrow();
  });

  it('names the room after the session id', () => {
    expect(wsSessionRoom('abc')).toBe('session:abc');
  });
});
