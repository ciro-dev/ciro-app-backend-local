import type { INestApplication } from '@nestjs/common';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { io, type Socket } from 'socket.io-client';

export interface TestSocket {
  socket: Socket;
  /** Every payload received for [event] so far. */
  received: (event: string) => unknown[];
  /** Resolves with the first payload of [event], received already or not. */
  next: <T = Record<string, unknown>>(event: string) => Promise<T>;
  close: () => void;
}

/** Opens a real Socket.IO connection as the owner of [token], ready to use. */
export async function connectSocket(
  app: INestApplication,
  token: string,
): Promise<TestSocket> {
  const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
  const socket = io(`http://127.0.0.1:${port}`, {
    auth: { token },
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  const log: { event: string; payload: unknown }[] = [];
  socket.onAny((event: string, payload: unknown) => {
    log.push({ event, payload });
  });

  const received = (event: string) =>
    log.filter((entry) => entry.event === event).map((entry) => entry.payload);

  const next = async <T>(event: string): Promise<T> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [first] = received(event);
      if (first !== undefined) return first as T;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      `No "${event}" within 5 s. Received: ${log.map((e) => e.event).join(', ') || 'nothing'}`,
    );
  };

  await new Promise<void>((resolve, reject) => {
    socket.once('connect_error', reject);
    // Sent by ChatGateway once the socket is in all of the user's rooms.
    socket.once('connected', () => resolve());
  });

  return { socket, received, next, close: () => socket.disconnect() };
}

/** Long enough for an event that should not arrive to have arrived. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 250));
