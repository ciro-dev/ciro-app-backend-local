import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { getWsUser, installWsAuth } from '../../common/ws/ws-auth.middleware';
import { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import type { TalkRequest } from './services/talk-request';
import {
  VoiceTranslateService,
  type TalkStart,
} from './services/voice-translate.service';

const MAX_REQUEST_ID_LENGTH = 64;
/** 100 ms is 3,200 bytes. Leaves room for an app that sends less often. */
const MAX_AUDIO_BYTES = 64_000;

/**
 * Talk and translate (Task 8): the user holds a button and speaks, and gets
 * text and audio in another language. For the other person's turn the app
 * sends the same events with the languages swapped.
 *
 * Payloads are checked by hand, not with a ValidationPipe: audio arrives ten
 * times a second, and every handler must see its events in the order sent.
 */
@WebSocketGateway({ cors: { origin: '*' } })
export class VoiceTranslateGateway
  implements OnGatewayInit, OnGatewayDisconnect
{
  private readonly logger = new Logger(VoiceTranslateGateway.name);
  /** The one active request of each socket, by socket ID. */
  private readonly requests = new Map<string, TalkRequest>();

  constructor(
    private readonly voiceTranslate: VoiceTranslateService,
    private readonly jwtService: JwtService,
    private readonly authSessions: AuthSessionsRepository,
  ) {}

  /** Installs nothing when another gateway already did. */
  afterInit(server: Server): void {
    installWsAuth(server, this.jwtService, this.authSessions);
  }

  handleDisconnect(client: Socket): void {
    void this.requests.get(client.id)?.cancel();
  }

  @SubscribeMessage('voiceTranslate:start')
  start(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown) {
    const user = getWsUser(client);
    const start = readStart(payload);
    if (!user || !start) {
      this.logger.warn(`Unusable voiceTranslate:start from ${client.id}`);
      return;
    }

    const { requestId } = start;
    const refuse = (reason: string) =>
      client.emit('voiceTranslate:error', { requestId, reason });
    if (this.requests.has(client.id)) {
      refuse('busy');
      return;
    }
    if (!this.voiceTranslate.isSupported(start)) {
      refuse('unsupported_language');
      return;
    }

    const request = this.voiceTranslate.create(
      user.userId,
      start,
      (event, data) =>
        client.emit(`voiceTranslate:${event}`, { requestId, ...data }),
      () => this.requests.delete(client.id),
    );
    this.requests.set(client.id, request);
    void request.start();
  }

  @SubscribeMessage('voiceTranslate:audio')
  audio(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown) {
    const { seq, pcm } = fieldsOf(payload);
    if (typeof seq !== 'number' || !Buffer.isBuffer(pcm)) return;
    if (pcm.length === 0 || pcm.length > MAX_AUDIO_BYTES || pcm.length % 2) {
      return;
    }
    this.requestOf(client, payload)?.audio(seq, pcm);
  }

  @SubscribeMessage('voiceTranslate:stop')
  stop(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown) {
    void this.requestOf(client, payload)?.stop();
  }

  @SubscribeMessage('voiceTranslate:cancel')
  cancel(@ConnectedSocket() client: Socket, @MessageBody() payload: unknown) {
    void this.requestOf(client, payload)?.cancel();
  }

  /** The socket's active request, if the payload is about that one. */
  private requestOf(client: Socket, payload: unknown): TalkRequest | undefined {
    const request = this.requests.get(client.id);
    return request?.requestId === fieldsOf(payload).requestId
      ? request
      : undefined;
  }
}

function fieldsOf(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)
    : {};
}

function readStart(payload: unknown): TalkStart | undefined {
  const { requestId, sourceLanguage, targetLanguage } = fieldsOf(payload);
  if (typeof requestId !== 'string' || !requestId) return undefined;
  if (requestId.length > MAX_REQUEST_ID_LENGTH) return undefined;
  return {
    requestId,
    // Anything that isn't a language on the list is refused as one.
    sourceLanguage: typeof sourceLanguage === 'string' ? sourceLanguage : '',
    targetLanguage: typeof targetLanguage === 'string' ? targetLanguage : '',
  };
}
