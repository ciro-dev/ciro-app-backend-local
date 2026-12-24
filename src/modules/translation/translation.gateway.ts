import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Logger, UsePipes, ValidationPipe } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { ChatRoomsRepository } from '../chat/chat-rooms.repository';
import { SubscribeTranslationDto } from './dto/subscribe-translation.dto';
import type { TranslationMode } from './dto/translation-fields';
import { ChangeTargetLanguageDto } from './dto/change-target-language.dto';
import { UnsubscribeTranslationDto } from './dto/unsubscribe-translation.dto';
import {
  TranslationManagerService,
  type TranslationManagerEventHandler,
  type TranslationUnavailableEvent,
  type CreditsLowEvent,
  type CreditsExhaustedEvent,
} from './services/translation-manager.service';
import { TranslationUsageEndReason } from './schemas/translation-usage.schema';
import { getWsUser, installWsAuth } from '../../common/ws/ws-auth.middleware';
import { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';

export interface AuthenticatedSocket extends Socket {
  user?: { userId: string; phoneNumber: string };
  /** Keys (`${roomId}:${speakerId}`) this socket is subscribed to (FR-009). */
  translationSubscriptions?: Set<string>;
}

/**
 * Validation for socket payloads. A plain ValidationPipe throws
 * BadRequestException, which Nest's WS handler swallows without logging;
 * this logs the failure and returns a WsException the client can read
 * on the `exception` event.
 */
function wsValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    transform: true,
    whitelist: true,
    exceptionFactory: (errors) => {
      const messages = errors.flatMap((e) =>
        Object.values(e.constraints ?? {}),
      );
      new Logger(TranslationGateway.name).warn(
        `[WS VALIDATION] ${messages.join('; ')}`,
      );
      return new WsException({ error: 'VALIDATION_FAILED', message: messages });
    },
  });
}

/**
 * v1 pinned-worker stance (T015a, analysis A1): in this release every active
 * translation pipeline is hosted on a single dedicated instance identified by
 * `TRANSLATION_CONFIG.workerRole` / `TRANSLATION_WORKER_ROLE`. Ownership of a
 * (room, speaker) pipeline is recorded in Redis at `xlation:owner:{room}:{speaker}`
 * (translation-state.service.ts), mirroring the `screenshare:active:*` lock.
 *
 * A subscribe arriving on a non-owner instance is expected to be routed to the
 * pinned worker via Redis (pub/sub or a queue), with control/billing events
 * (`translation:subscribed`, captions, `credits_low`, etc.) returned to the
 * originating socket through the existing Socket.IO Redis adapter. True
 * cross-instance pipeline distribution (multiple workers sharing pipelines) is
 * explicitly deferred past v1.
 */
@WebSocketGateway({
  cors: { origin: '*' }, // Rely on strict app config typically, simplified for WS
})
export class TranslationGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    TranslationManagerEventHandler
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TranslationGateway.name);
  /** The socket that asked last, per (user, room, speaker). */
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly chatRoomsRepository: ChatRoomsRepository,
    private readonly translationManagerService: TranslationManagerService,
    // Lets the handshake refuse tokens of revoked sessions (logout, watch unlink).
    private readonly authSessions: AuthSessionsRepository,
    // Lets logout end a revoked session's open sockets.
    private readonly wsSessions: WsSessionsService,
  ) {
    this.translationManagerService.setEventHandler(this);
  }

  /**
   * Run 3: both gateways share the default namespace; installWsAuth registers
   * the handshake middleware only once, whichever gateway initializes first.
   * Both pass the session checker, so either one installs the same check.
   */
  afterInit(server: Server) {
    installWsAuth(server, this.jwtService, this.authSessions);
    this.wsSessions.attach(server);
  }

  async handleConnection(client: AuthenticatedSocket) {
    try {
      const user = getWsUser(client);
      if (!user) throw new Error('Unauthenticated socket');
      client.user = user;
      await client.join(`user:${client.user.userId}`);

      this.logger.log(
        `[WS CONNECTED] User: ${client.user.userId} | Socket: ${client.id}`,
      );
    } catch (error) {
      this.logger.warn(
        `[WS REJECTED] Socket: ${client.id} | Reason: ${(error as Error).message}`,
      );
      client.disconnect(true);
    }
  }

  /** FR-009/FR-014: unsubscribes from every (room, speaker) this socket subscribed to. */
  async handleDisconnect(client: AuthenticatedSocket): Promise<void> {
    if (!client.user || !client.translationSubscriptions) return;

    const userId = client.user.userId;
    for (const key of client.translationSubscriptions) {
      // The app reconnects before the server notices that the old socket is
      // gone. That late disconnect must not end the new socket's subscription.
      if (this.owners.get(`${userId}:${key}`) !== client.id) continue;
      this.owners.delete(`${userId}:${key}`);
      const [roomId, speakerId] = key.split(':');
      await this.translationManagerService.unsubscribe(
        roomId,
        speakerId,
        userId,
        TranslationUsageEndReason.LEFT_CALL,
      );
    }
    client.translationSubscriptions.clear();
  }

  /** FR-019: a listener may only subscribe to translation for calls/rooms they belong to. */
  private async assertRoomMember(
    userId: string,
    roomId: string,
  ): Promise<boolean> {
    // 1-to-1 calls use a LiveKit room named `call_<callerId>_<receiverId>`
    // (chat.gateway.ts handleAcceptCall), not a ChatRoom _id.
    const callRoom = /^call_([a-f0-9]{24})_([a-f0-9]{24})$/i.exec(roomId);
    if (callRoom) {
      return callRoom[1] === userId || callRoom[2] === userId;
    }

    if (!/^[a-f0-9]{24}$/i.test(roomId)) return false;

    const room = await this.chatRoomsRepository.findOne({
      _id: roomId,
      participants: userId,
    });
    return room !== null;
  }

  private subscriptionKey(roomId: string, speakerId: string): string {
    return `${roomId}:${speakerId}`;
  }

  @UsePipes(wsValidationPipe())
  @SubscribeMessage('translation:subscribe')
  async handleSubscribe(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: SubscribeTranslationDto,
  ) {
    await this.handleSubscribeRequest(
      client,
      payload.roomId,
      payload.speakerId,
      payload.targetLanguage,
      payload.mode ?? 'captions',
    );
  }

  @UsePipes(wsValidationPipe())
  @SubscribeMessage('translation:changeLanguage')
  async handleChangeLanguage(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: ChangeTargetLanguageDto,
  ) {
    await this.handleSubscribeRequest(
      client,
      payload.roomId,
      payload.speakerId,
      payload.targetLanguage,
      payload.mode ?? 'captions',
    );
  }

  /** FR-009: explicit unsubscribe; idempotent (contracts/socket-events.md). */
  @UsePipes(wsValidationPipe())
  @SubscribeMessage('translation:unsubscribe')
  async handleUnsubscribe(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: UnsubscribeTranslationDto,
  ) {
    if (!client.user) return;

    this.release(
      client,
      client.user.userId,
      this.subscriptionKey(payload.roomId, payload.speakerId),
    );
    await this.translationManagerService.unsubscribe(
      payload.roomId,
      payload.speakerId,
      client.user.userId,
    );

    client.emit('translation:unsubscribed', {
      roomId: payload.roomId,
      speakerId: payload.speakerId,
    });
  }

  /** Shared by `translation:subscribe` and `translation:changeLanguage` (contracts/socket-events.md). */
  private async handleSubscribeRequest(
    client: AuthenticatedSocket,
    roomId: string,
    speakerId: string,
    targetLanguage: string,
    mode: TranslationMode,
  ): Promise<void> {
    if (!client.user) {
      client.emit('translation:denied', {
        roomId,
        speakerId,
        reason: 'unauthenticated',
      });
      return;
    }

    const isMember = await this.assertRoomMember(client.user.userId, roomId);
    if (!isMember) {
      client.emit('translation:denied', {
        roomId,
        speakerId,
        reason: 'not_a_participant',
      });
      return;
    }

    // Before the wait, so a disconnect during it ends the subscription too.
    const { userId } = client.user;
    const key = this.subscriptionKey(roomId, speakerId);
    (client.translationSubscriptions ??= new Set()).add(key);
    this.owners.set(`${userId}:${key}`, client.id);

    const result = await this.translationManagerService.subscribe(
      roomId,
      speakerId,
      userId,
      targetLanguage,
      mode,
    );
    if (result.status === 'denied' || result.status === 'unavailable') {
      this.release(client, userId, key);
    }

    // Server -> client event shapes below are load-bearing client contracts
    // (contracts/socket-events.md, Constitution IV) — coordinate with the
    // Flutter app before changing event names or payload fields.
    switch (result.status) {
      case 'subscribed':
        client.emit('translation:subscribed', {
          roomId,
          speakerId,
          targetLanguage: result.targetLanguage,
          remainingSeconds: result.remainingSeconds,
          mode,
          ...(result.voiceIdentity
            ? { voiceIdentity: result.voiceIdentity }
            : {}),
          ...(result.model ? { model: result.model } : {}),
        });
        break;
      case 'denied':
        client.emit('translation:denied', {
          roomId,
          speakerId,
          reason: result.reason,
        });
        break;
      case 'unavailable':
        client.emit('translation_unavailable', {
          roomId,
          speakerId,
          reason: result.reason,
          transient: result.transient,
        });
        break;
    }
  }

  /** Forgets a subscription, unless a newer socket of the user holds it. */
  private release(
    client: AuthenticatedSocket,
    userId: string,
    key: string,
  ): void {
    client.translationSubscriptions?.delete(key);
    if (this.owners.get(`${userId}:${key}`) === client.id) {
      this.owners.delete(`${userId}:${key}`);
    }
  }

  /** FR-014/SC-010: relays an async pipeline failure to the affected listener's personal room. */
  onTranslationUnavailable(
    listenerId: string,
    event: TranslationUnavailableEvent,
  ): void {
    this.server.to(`user:${listenerId}`).emit('translation_unavailable', event);
  }

  /** FR-024a/SC-015: relays the one-time low-balance warning to the listener's personal room. */
  onCreditsLow(listenerId: string, event: CreditsLowEvent): void {
    this.server.to(`user:${listenerId}`).emit('credits_low', event);
  }

  /** FR-023/FR-024/SC-012: relays the exhaustion/branch-close notification to the listener. */
  onCreditsExhausted(listenerId: string, event: CreditsExhaustedEvent): void {
    this.server.to(`user:${listenerId}`).emit('credits_exhausted', event);
  }
}
