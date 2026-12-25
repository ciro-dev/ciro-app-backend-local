import {
  WebSocketGateway,
  SubscribeMessage,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import {
  HttpException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import {
  Inject,
  Logger,
  UsePipes,
  ValidationPipe,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { Redis } from 'ioredis';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { ChatService } from './chat.service';
import { SendMessageDto } from './dto/send-message.dto';
import { MarkReadDto } from './dto/mark-read.dto';
import { MarkDeliveredDto } from './dto/mark-delivered.dto';
import { DeleteForEveryoneDto } from './dto/delete-for-everyone.dto';
import { AppStateDto } from './dto/app-state.dto';
import { UsersService } from '../users/users.service';
import { RequestCallDto } from './dto/request-call.dto';
import { AcceptCallDto } from './dto/accept-call.dto';
import { RejectCallDto } from './dto/reject-call.dto';
import type { MessageDocument } from './schemas/message.schema';
import { CHAT_CONFIG } from './chat.config';
import {
  CallPushService,
  type CallInvite,
  type CallStopReason,
} from '../notifications/call-push.service';
import { PushService } from '../notifications/push.service';
import { countInWindow } from '../../common/utils/count-in-window.util';
import { ChatRoomsRepository } from './chat-rooms.repository';
import { StatusService } from '../status/status.service';
import { CreateStatusDto } from '../status/dto/create-status.dto';
import { LocationBatchService } from '../map/location-batch.service';
import { getWsUser, installWsAuth } from '../../common/ws/ws-auth.middleware';
import { PresenceService } from './presence.service';
import { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';
import { UserSettingsReader } from '../users/settings/user-settings.reader';
import { PrivacyAudience } from '../users/schemas/user.schema';

interface AuthenticatedSocket extends Socket {
  user?: { userId: string; phoneNumber: string };
}

/** What this gateway keeps on `socket.data` (the handshake sets `user`). */
interface ChatSocketData {
  /** Set by the `appState` event. A socket that never sent it is foreground. */
  background?: boolean;
}

/** Outgoing 1-on-1 call that has not been answered yet. */
interface PendingCall {
  /**
   * Who is being called. Null after a block: then nothing rings, and for the
   * caller it looks like a person who does not answer.
   */
  targetId: string | null;
  /** The caller's socket that placed the call: only it gets the answer. */
  callerSocketId: string;
  invite: Omit<CallInvite, 'ringMs'>;
  /** Ends the call when nobody answers. */
  timer: NodeJS.Timeout;
  endsAt: number;
  /** Settles once the pushes are out: whether they reached a phone. */
  pushed: Promise<boolean>;
}

@WebSocketGateway({
  cors: { origin: '*' }, // Rely on strict app config typically, simplified for WS
})
export class ChatGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleInit,
    OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  // userId -> ids of their sockets on THIS instance. A user can have several
  // (two phones, or a reconnect racing the old socket's close). Events for a
  // user go to the `user:{userId}` room, which reaches every socket on every
  // instance; this map is only the local fallback when Redis is unreachable.
  private userSockets = new Map<string, Set<string>>();
  private activeCalls = new Map<string, string>(); // userId -> partnerId (1-on-1 calls)
  // userId -> the socket their 1-on-1 call runs on. Only that socket dropping
  // starts the reconnect grace; the user's other devices are not in the call.
  private callSockets = new Map<string, string>();
  // Run 4: userId -> timer that ends their 1-on-1 call if they stay disconnected.
  private callGraceTimers = new Map<string, NodeJS.Timeout>();
  // Run 5: userId -> timer that shows them offline if no socket comes back.
  private offlineTimers = new Map<string, NodeJS.Timeout>();
  // Outgoing 1-on-1 calls that have been requested but not yet accepted/rejected.
  // callerId -> call. Lets us notify the callee if the caller cancels before
  // it is answered (activeCalls is only populated on accept), and ring a phone
  // whose app connects only now, because the call push started it.
  private pendingCalls = new Map<string, PendingCall>();
  // callerId -> their newest requestCall, while the server still looks the
  // other person up. Hanging up removes it, and then nobody rings.
  private callRequests = new Map<string, symbol>();
  // userId -> the socket that joined their current group call, so closing
  // one of their other devices does not take them out of the call.
  private groupCallSockets = new Map<string, string>();
  // FR-038: extended to track recorders, start time and call type (data-model.md §3a)
  private activeGroupCalls = new Map<
    string,
    {
      participants: Set<string>;
      recorders: Set<string>;
      startedAt: Date;
      isVideo: boolean;
    }
  >();
  private userRoomIds = new Map<string, string[]>(); // userId -> roomIds (cached for disconnect broadcast)
  // FR-012: tracks which chatRoomId each userId is actively sharing in (for disconnect cleanup)
  private userScreenShares = new Map<string, string>(); // userId -> chatRoomId

  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private jwtService: JwtService,
    private chatService: ChatService,
    private usersService: UsersService,
    private configService: ConfigService,
    private pushService: PushService,
    private callPush: CallPushService,
    private chatRoomsRepository: ChatRoomsRepository,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @Inject(forwardRef(() => StatusService))
    private statusService: StatusService,
    @Inject(forwardRef(() => LocationBatchService))
    private locationBatchService: LocationBatchService,
    private presenceService: PresenceService,
    // Lets the handshake refuse tokens of revoked sessions (logout, watch unlink).
    private authSessions: AuthSessionsRepository,
    // Lets logout end a revoked session's open sockets.
    private wsSessions: WsSessionsService,
    // The user's "last seen" privacy setting for presence events. Optional
    // for older test setups: without it presence goes to every room member.
    @Optional() private settingsReader?: UserSettingsReader,
  ) {}

  /**
   * Sends `userStatus { userId, isOnline }` to the people allowed to see
   * [userId]'s presence (their "last seen" privacy setting):
   * - `everyone`: every room of theirs, as before (minus [exceptSocket]'s
   *   own copy, when given);
   * - `contacts`: only room partners whose number is in [userId]'s address
   *   book, through their personal `user:` rooms;
   * - `nobody`: no one.
   * People in a block with [userId] never get it. Never throws.
   */
  private async emitPresence(
    userId: string,
    isOnline: boolean,
    roomIds: string[],
    exceptSocket?: AuthenticatedSocket,
  ): Promise<void> {
    const payload = { userId, isOnline };
    try {
      const audience = this.settingsReader
        ? await this.settingsReader.audienceOf(userId, 'lastSeen')
        : PrivacyAudience.EVERYONE;
      if (audience === PrivacyAudience.NOBODY) return;
      const blocked = this.settingsReader
        ? await this.settingsReader.blockedEitherWay(userId)
        : new Set<string>();
      if (audience === PrivacyAudience.EVERYONE) {
        const blockedRooms = [...blocked].map((id) => `user:${id}`);
        for (const roomId of roomIds) {
          (exceptSocket ?? this.server)
            .to(roomId)
            .except(blockedRooms)
            .emit('userStatus', payload);
        }
        return;
      }
      const partners = await this.chatRoomsRepository.getRoomPartnerIds(userId);
      const contacts = await this.settingsReader!.contactIdsAmong(
        userId,
        partners,
      );
      for (const id of contacts) {
        if (blocked.has(id)) continue;
        this.server.to(`user:${id}`).emit('userStatus', payload);
      }
    } catch (err) {
      this.logger.warn(
        `[Presence] userStatus for ${userId} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * `isOnline` for a location update of [userId]. It goes only to contacts, so
   * only a "last seen: nobody" setting hides it.
   */
  private async isOnlineForContacts(userId: string): Promise<boolean> {
    if (!this.settingsReader) return true;
    try {
      return (
        (await this.settingsReader.audienceOf(userId, 'lastSeen')) !==
        PrivacyAudience.NOBODY
      );
    } catch {
      return false;
    }
  }

  /** 018-snap-map-realtime (FR-006a): one batch per location peer. */
  onModuleInit() {
    this.locationBatchService.onFlush((peerId, updates) => {
      this.emitToUser(peerId, 'locationUpdate', { updates });
    });
  }

  /**
   * 026 (contracts/socket-events.md): targets every socket of one user via
   * the personal `user:{userId}` room (fanned out across instances by the
   * Redis adapter). Callers emit only after their transaction commits; a
   * failed emit is logged and ignored because clients recover on their next
   * REST fetch.
   */
  emitToUser(userId: string, event: string, payload: unknown): void {
    try {
      this.server.to(`user:${userId}`).emit(event, payload);
    } catch (err) {
      this.logger.warn(
        `emitToUser(${userId}, ${event}) failed: ${(err as Error).message}`,
      );
    }
  }

  onModuleDestroy() {
    for (const timer of this.callGraceTimers.values()) clearTimeout(timer);
    this.callGraceTimers.clear();
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    for (const call of this.pendingCalls.values()) clearTimeout(call.timer);
    this.pendingCalls.clear();
  }

  /**
   * Run 5: shows [userId] offline after PRESENCE_OFFLINE_GRACE_MS, unless a
   * socket of theirs (on any instance) is open by then.
   */
  private scheduleOffline(userId: string): void {
    this.cancelOfflineTimer(userId);
    const timer = setTimeout(() => {
      this.offlineTimers.delete(userId);
      void this.markOfflineIfGone(userId);
    }, CHAT_CONFIG.PRESENCE_OFFLINE_GRACE_MS);
    this.offlineTimers.set(userId, timer);
  }

  private async markOfflineIfGone(userId: string): Promise<void> {
    try {
      const open = await this.presenceService.count(userId).catch(() => 0);
      if (open > 0 || this.userSockets.has(userId)) return;

      await this.usersService.updateOnlineStatus(userId, false);
      await this.emitPresence(
        userId,
        false,
        this.userRoomIds.get(userId) ?? [],
      );
      this.userRoomIds.delete(userId);
    } catch (err) {
      this.logger.warn(
        `[Presence] offline update failed for ${userId}: ${(err as Error).message}`,
      );
    }
  }

  /** Returns true when an offline flip was pending (the user never looked offline). */
  private cancelOfflineTimer(userId: string): boolean {
    const timer = this.offlineTimers.get(userId);
    if (!timer) return false;
    clearTimeout(timer);
    this.offlineTimers.delete(userId);
    return true;
  }

  /**
   * Run 4: a dropped socket no longer ends the 1-on-1 call at once (the app
   * disconnects when minimized). The partner is told only if [userId] is still
   * offline, and still in the same call, after CALL_RECONNECT_GRACE_MS.
   * Same idea as the translation pipeline's grace timer.
   *
   * [droppedSocketId] is the call's socket that closed. A socket the user
   * opens meanwhile takes the call over (see handleConnection), and then the
   * timer leaves the call alone.
   */
  private startCallGrace(userId: string, droppedSocketId: string): void {
    const partnerId = this.activeCalls.get(userId);
    if (!partnerId) return;

    this.cancelCallGrace(userId);
    const timer = setTimeout(() => {
      this.callGraceTimers.delete(userId);
      if (this.activeCalls.get(userId) !== partnerId) return;
      if (this.callSockets.get(userId) !== droppedSocketId) return;

      this.emitToUser(partnerId, 'callEnded', { reason: 'peer_disconnected' });
      this.clearCall(userId, partnerId);
      this.logger.log(
        `[Call] ${userId} did not reconnect; ended call with ${partnerId}`,
      );
    }, CHAT_CONFIG.CALL_RECONNECT_GRACE_MS);
    this.callGraceTimers.set(userId, timer);
  }

  /** What the phones of the called person get about [call]. */
  private inviteTo(call: PendingCall): CallInvite {
    const ringMs = Math.max(0, call.endsAt - Date.now());
    return { ...call.invite, ringMs };
  }

  /** Takes [callerId]'s unanswered call out of the list, if there is one. */
  private takePendingCall(callerId: string): PendingCall | undefined {
    const call = this.pendingCalls.get(callerId);
    if (!call) return undefined;
    clearTimeout(call.timer);
    this.pendingCalls.delete(callerId);
    return call;
  }

  /** Ends [callerId]'s unanswered call: the other person's phones stop ringing. */
  private cancelPendingCall(
    callerId: string,
    reason: CallStopReason,
  ): PendingCall | undefined {
    const call = this.takePendingCall(callerId);
    if (call?.targetId) {
      const { callId } = call.invite;
      this.emitToUser(call.targetId, 'callEnded', { callId, reason });
      this.stopClosedApps(call, reason);
    }
    return call;
  }

  /** The part of the phones of the called person that no socket reaches. */
  private stopClosedApps(call: PendingCall, reason: CallStopReason): void {
    const { targetId, invite, pushed } = call;
    if (!targetId) return;
    // After the call push, never before it: that phone would ring to the end.
    void pushed
      .then((reached) =>
        reached
          ? this.callPush.stopRinging(targetId, invite.callId, reason)
          : undefined,
      )
      .catch((err: Error) =>
        this.logger.warn(`[Call] stop push failed: ${err.message}`),
      );
  }

  private endUnansweredCall(callerId: string): void {
    const call = this.cancelPendingCall(callerId, 'no_answer');
    if (!call) return;
    this.server.to(call.callerSocketId).emit('callEnded', {
      callId: call.invite.callId,
      reason: 'no_answer',
    });
    this.logger.log(`[Call] Nobody answered the call of ${callerId}`);
  }

  /** Whether [userId] is in a call, places one or is being called. */
  private isBusy(userId: string): boolean {
    if (this.activeCalls.has(userId) || this.pendingCalls.has(userId)) {
      return true;
    }
    for (const call of this.pendingCalls.values()) {
      if (call.targetId === userId) return true;
    }
    for (const call of this.activeGroupCalls.values()) {
      if (call.participants.has(userId)) return true;
    }
    return false;
  }

  /** Counts a call of [userId]. False above CALLS_PER_MINUTE. */
  private async mayPlaceCall(userId: string): Promise<boolean> {
    // Without Redis there is no count, and calls go on.
    const placed = await countInWindow(this.redis, `calls:${userId}`, 60).catch(
      () => 0,
    );
    return placed <= CHAT_CONFIG.CALLS_PER_MINUTE;
  }

  /** The caller's photo, unless their privacy settings hide it from [viewerId]. */
  private async callerPhoto(
    viewerId: string,
    callerId: string,
    avatarUrl?: string,
  ): Promise<string> {
    if (!avatarUrl) return '';
    const visible = await this.settingsReader?.visibilityOf(viewerId, callerId);
    return visible && !visible.profilePhoto ? '' : avatarUrl;
  }

  /** A LiveKit token that lets [identity] into the call in [room]. */
  private callToken(
    identity: string,
    room: string,
    name?: string,
  ): Promise<string> {
    const token = new AccessToken(
      this.configService.get<string>('LIVEKIT_API_KEY'),
      this.configService.get<string>('LIVEKIT_API_SECRET'),
      { identity, name, ttl: CHAT_CONFIG.CALL_TOKEN_TTL },
    );
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
    });
    return token.toJwt();
  }

  /** Forgets a 1-on-1 call between [a] and [b], with its sockets and timers. */
  private clearCall(a: string, b: string): void {
    for (const id of [a, b]) {
      this.activeCalls.delete(id);
      this.callSockets.delete(id);
      this.cancelCallGrace(id);
    }
  }

  /**
   * Whether [userId] has an open socket, on any instance. Falls back to this
   * instance's sockets when Redis is unreachable.
   */
  private async isOnline(userId: string): Promise<boolean> {
    if (this.userSockets.has(userId)) return true;
    const open = await this.presenceService.count(userId).catch(() => 0);
    return open > 0;
  }

  /**
   * Whether [userId] has a socket in the foreground, on any instance. A
   * backgrounded app keeps its socket for a while (and iOS suspends it), so
   * an open socket alone does not mean the user will see a message: they
   * get a push unless one of their sockets is in the foreground.
   */
  private async hasForegroundSocket(userId: string): Promise<boolean> {
    try {
      const sockets = await this.server.in(`user:${userId}`).fetchSockets();
      return sockets.some(
        (s) => !(s.data as ChatSocketData | undefined)?.background,
      );
    } catch (err) {
      this.logger.warn(
        `fetchSockets(user:${userId}) failed: ${(err as Error).message}`,
      );
      return this.userSockets.has(userId);
    }
  }

  private cancelCallGrace(userId: string): void {
    const timer = this.callGraceTimers.get(userId);
    if (!timer) return;
    clearTimeout(timer);
    this.callGraceTimers.delete(userId);
  }

  /** Public accessor so MapService can drop `userId`'s not-yet-flushed batch
   * entry when hiding their marker (Ghost Mode) — see LocationBatchService.cancel. */
  cancelPendingLocationUpdates(userId: string): void {
    this.locationBatchService.cancel(userId);
  }

  /**
   * Run 3: sockets are authenticated in the handshake (ws-auth.middleware.ts),
   * so a bad token reaches the client as `connect_error` with a reason it can
   * act on, instead of a silent server-side disconnect.
   */
  afterInit(server: Server) {
    installWsAuth(server, this.jwtService, this.authSessions);
    this.wsSessions.attach(server);
  }

  async handleConnection(client: AuthenticatedSocket) {
    try {
      // --- 1. The handshake middleware already verified the token ---
      const user = getWsUser(client);
      if (!user) throw new Error('Unauthenticated socket');
      client.user = user;

      // --- 2. Register the socket before any slow work (Run 5) ---
      // Registering first means a disconnect of the user's previous socket,
      // racing with this connect, already sees this one and never marks the
      // user offline.
      const local = this.userSockets.get(user.userId) ?? new Set<string>();
      local.add(client.id);
      this.userSockets.set(user.userId, local);
      // Personal user-room so the server can target a specific user with events
      // (calls, pushes-or-not, new chat rooms). Joined before the slow room
      // lookup, so a message sent meanwhile already sees this socket.
      await client.join(`user:${user.userId}`);
      // A Redis outage must not reject the socket: assume first socket, which
      // at worst repeats an "online" broadcast.
      const isFirstSocket = await this.presenceService
        .connect(user.userId, client.id)
        .catch((err: Error) => {
          this.logger.warn(`presence.connect failed: ${err.message}`);
          return true;
        });
      // Back within the grace periods: no offline flip, the call carries on.
      const offlinePending = this.cancelOfflineTimer(user.userId);
      if (this.activeCalls.has(user.userId)) {
        // The newest socket of a user in a call is taken to be the call's
        // device coming back (a reconnect, or a new socket racing the old
        // one's close), so it takes the call over.
        this.callSockets.set(user.userId, client.id);
        this.cancelCallGrace(user.userId);
      }

      // --- 3. Auto-join ALL of the user's rooms on connect (WhatsApp-style) ---
      // Fetch all chat rooms the user is a participant in from MongoDB
      const userRooms = await this.chatService.getUserRoomsForSocket(
        user.userId,
      );

      const roomIds = userRooms.map((room) => room._id.toString());
      if (roomIds.length > 0) {
        // Use Socket.IO's join to subscribe this socket to all room channels at once
        await client.join(roomIds);
      }
      this.userRoomIds.set(user.userId, roomIds);

      this.logger.log(
        `[WS CONNECTED] User: ${user.userId} | Socket: ${client.id} | Auto-joined ${roomIds.length} room(s)`,
      );

      // --- 4. Online: only on the user's first socket, and only if they were
      // not just about to be shown offline (then nobody saw them leave) ---
      if (isFirstSocket && !offlinePending) {
        await this.usersService.updateOnlineStatus(user.userId, true);
        await this.emitPresence(user.userId, true, roomIds, client);
      }

      // T090: FR-038 replay active group calls so the client can show Join Call pill immediately
      for (const [chatRoomId, callEntry] of this.activeGroupCalls.entries()) {
        if (roomIds.includes(chatRoomId)) {
          client.emit('groupCallActive', {
            chatRoomId,
            participantCount: callEntry.participants.size,
            isVideo: callEntry.isVideo,
            startedAt: callEntry.startedAt.toISOString(),
          });
        }
      }

      // Somebody is calling this user right now. The app may be open only
      // because the call push started it. Sent before `connected`, so that an
      // app that shows another call then knows that it is over.
      for (const call of this.pendingCalls.values()) {
        if (call.targetId === user.userId) {
          client.emit('incomingCall', this.inviteTo(call));
        }
      }

      // Notify the client that connection + room-joining was successful
      client.emit('connected', {
        userId: client.user.userId,
        joinedRooms: roomIds,
      });
    } catch (error) {
      this.logger.warn(
        `[WS REJECTED] Socket: ${client.id} | Reason: ${(error as Error).message}`,
      );
      client.disconnect();
    }
  }

  async handleDisconnect(client: AuthenticatedSocket) {
    if (client.user) {
      const userId = client.user.userId;
      const local = this.userSockets.get(userId);
      local?.delete(client.id);
      if (local?.size === 0) this.userSockets.delete(userId);

      // --- Presence (Run 5): offline only once the user's LAST socket, on any
      // instance, has been gone for PRESENCE_OFFLINE_GRACE_MS ---
      const remainingSockets = await this.presenceService
        .disconnect(userId, client.id)
        .catch((err: Error) => {
          this.logger.warn(`presence.disconnect failed: ${err.message}`);
          return 0;
        });
      if (remainingSockets === 0) {
        this.scheduleOffline(userId);
      }

      // --- Active 1-on-1 call: give the user a grace period to reconnect ---
      // Only when the call's own socket closed: a stale socket closing after
      // the user already reconnected, or one of their other devices closing,
      // must not touch the call.
      if (this.callSockets.get(userId) === client.id) {
        this.startCallGrace(userId, client.id);
      }

      // --- Cancel a pending (unanswered) outgoing call on disconnect ---
      // Only when the socket that placed the call closed.
      if (this.pendingCalls.get(userId)?.callerSocketId === client.id) {
        this.cancelPendingCall(userId, 'caller_disconnected');
      }

      // --- FR-026: Clean up group calls on disconnect ---
      // Only when the socket that joined the call closed (or it is unknown).
      const groupSocket = this.groupCallSockets.get(userId);
      if (groupSocket === undefined || groupSocket === client.id) {
        for (const [chatRoomId, callEntry] of this.activeGroupCalls.entries()) {
          if (callEntry.participants.has(userId)) {
            this._handleGroupCallLeave(chatRoomId, userId);
            break; // A user can only be in one group call at a time
          }
        }
      }

      // --- T005/FR-012: Clean up screen share lock on disconnect ---
      await this._handleScreenShareDisconnect(client.user.userId);
    }
    this.logger.log(
      `[WS DISCONNECTED] Socket: ${client.id} | User: ${client.user?.userId ?? 'unauthenticated'}`,
    );
  }

  /**
   * Allows clients to manually join a specific room (e.g., after creating a new group).
   * Since rooms are auto-joined on connection, this is mainly needed for newly created rooms.
   */
  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody('roomId') roomId: string,
  ) {
    if (!client.user) return;
    const { userId } = client.user;
    if (!(await this.chatRoomsRepository.isRoomMember(userId, roomId))) {
      this.logger.warn(`[WS] ${userId} may not join the requested room`);
      return { event: 'joinRoomDenied', data: roomId };
    }
    await client.join(roomId);
    this.logger.log(`User ${userId} manually joined room ${roomId}`);
    return { event: 'joinedRoom', data: roomId };
  }

  /**
   * The app reports when it moves to the foreground or the background (and
   * again after each connect). A user whose sockets are all in the
   * background gets a push for new messages (see hasForegroundSocket).
   */
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('appState')
  handleAppState(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: AppStateDto,
  ) {
    if (!client.user) return;
    (client.data as ChatSocketData).background = payload.state === 'background';
  }

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('uploadStatus')
  async handleUploadStatus(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: CreateStatusDto,
  ) {
    if (!client.user) return;

    try {
      const { status } = await this.statusService.createStatus(
        client.user.userId,
        payload,
      );
      client.emit('statusUploaded', {
        clientStatusId: status.clientStatusId,
        id: status.id,
        createdAt: status.createdAt,
      });
    } catch (e) {
      const message = (e as Error).message;
      this.logger.error(`Upload Status Error: ${message}`);
      client.emit('error', { message });
    }
  }

  @SubscribeMessage('statusViewed')
  async handleStatusViewed(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody('statusId') statusId: string,
  ) {
    if (!client.user || !statusId) return;

    try {
      await this.statusService.recordView(statusId, client.user.userId);
    } catch (e) {
      this.logger.error(`Status Viewed Error: ${(e as Error).message}`);
    }
  }

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: SendMessageDto,
  ) {
    if (!client.user) return;
    // Capture into a local const so TypeScript's narrowing persists inside closures.
    const user = client.user;

    try {
      // Only ids: logs must never hold what people write to each other.
      this.logger.log(
        `Message ${payload.clientMessageId} from ${user.userId} for room ${payload.chatRoomId}`,
      );

      const { message, isNew } = await this.chatService.saveMessage(
        user.userId,
        payload,
      );

      // ── Always ACK the sender ────────────────────────────────────────────────
      // Emit messageSent regardless of whether the message is new or a duplicate.
      // If isNew=false the client is retrying after a dropped ACK — it still
      // needs this confirmation to promote the message from pending → sent.
      client.emit('messageSent', {
        clientMessageId: payload.clientMessageId,
        createdAt: (message as MessageDocument & { createdAt?: Date })
          .createdAt,
      });

      // ── Only broadcast on first delivery ─────────────────────────────────────
      // Suppress newMessage for duplicates so recipients never see the same
      // message twice (idempotency contract).
      if (isNew) {
        client.broadcast.to(payload.chatRoomId).emit('newMessage', message);

        // Push to participants who have no socket in the foreground: closed
        // apps, and backgrounded apps whose socket is still open (iOS
        // suspends those, so the newMessage emit never reaches them).
        const room = await this.chatRoomsRepository.findById(
          payload.chatRoomId,
        );
        if (room) {
          const recipients = room.participants
            .map((participantId) => participantId.toString())
            .filter((id) => id !== user.userId);
          // saveMessage populates senderId with { name, phoneNumber }.
          const sender = message.senderId as unknown as
            | { name?: string }
            | undefined;
          const senderName = sender?.name?.trim() || user.phoneNumber;
          await Promise.all(
            recipients.map(async (id) => {
              if (await this.hasForegroundSocket(id)) return;
              this.pushService
                .notifyOfflineUser(id, {
                  content: message.content ?? '',
                  senderName,
                  roomId: payload.chatRoomId,
                  clientMessageId: payload.clientMessageId,
                })
                .catch(() => {});
            }),
          );
        }
      } else {
        this.logger.log(
          `⚡ Duplicate suppressed for clientMessageId: ${payload.clientMessageId}`,
        );
      }
    } catch (e) {
      const errorMessage = (e as Error).message;
      if (e instanceof HttpException && e.getStatus() < 500) {
        // Refused for good (not in the chat, blocked). The app must stop
        // sending this message again. The reason does not say who blocked.
        this.logger.warn(`Message refused for ${user.userId}: ${errorMessage}`);
        client.emit('messageFailed', {
          clientMessageId: payload.clientMessageId,
          chatRoomId: payload.chatRoomId,
          reason: 'not_allowed',
        });
        return;
      }
      this.logger.error(`Send message error: ${errorMessage}`);
      client.emit('error', { message: errorMessage });
    }
  }

  @SubscribeMessage('typing')
  handleTyping(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { roomId: string; isTyping: boolean },
  ) {
    if (!client.user) return;
    // The server puts a socket only in the rooms of its user, so this is the
    // membership check, without a database query for every key press.
    if (!client.rooms.has(payload?.roomId)) return;
    // Broadcast to everyone in the room EXCEPT the sender
    client.to(payload.roomId).emit('userTyping', {
      chatRoomId: payload.roomId,
      userId: client.user.userId,
      phoneNumber: client.user.phoneNumber,
      isTyping: payload.isTyping,
    });
  }

  /**
   * 018-snap-map-realtime (FR-006/FR-006a): persists immediately, then
   * enqueues into the batch accumulator for each location peer — the
   * gateway does NOT re-emit each event instantly (thundering-herd guard,
   * SC-012). Ghost-mode users persist but are never enqueued for fan-out.
   */
  @SubscribeMessage('shareLocation')
  async handleShareLocation(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { longitude: number; latitude: number },
  ) {
    if (!client.user) return;
    const userId = client.user.userId;
    const longitude = Number(payload?.longitude);
    const latitude = Number(payload?.latitude);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;

    const lastUpdatedAt = await this.usersService.updateLocation(
      userId,
      longitude,
      latitude,
    );

    const isGhost = await this.usersService.isGhostMode(userId);
    if (isGhost) return;

    const peerIds = await this.usersService.findLocationPeerIds(userId);
    if (!peerIds.length) return;
    const isOnline = await this.isOnlineForContacts(userId);
    for (const peerId of peerIds) {
      this.locationBatchService.enqueue(peerId, userId, {
        userId,
        longitude,
        latitude,
        isOnline,
        lastUpdatedAt: lastUpdatedAt.toISOString(),
      });
    }
  }

  /**
   * 018-snap-map-realtime: the explicit "Stop Sharing" action. Distinct from
   * Ghost Mode (a standing preference) — this excludes the user from
   * Following-tab queries going forward AND immediately tells already-open
   * viewers to drop the marker, rather than leaving it visible (stale) until
   * their next REST refresh or the 2h TTL sweep.
   */
  @SubscribeMessage('stopSharingLocation')
  async handleStopSharingLocation(
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    if (!client.user) return;
    const userId = client.user.userId;
    await this.usersService.setSharingLocation(userId, false);
    const peerIds = await this.usersService.findLocationPeerIds(userId);
    // Drop any update enqueued moments ago but not yet flushed — otherwise
    // it flushes right after this and resurrects the marker we just hid.
    this.locationBatchService.cancel(userId);

    for (const peerId of peerIds) {
      this.emitToUser(peerId, 'locationHidden', { userId });
    }
  }

  /**
   * Used when a client physically receives the active packet to track 2 grey ticks.
   */
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('markDelivered')
  async handleMarkDelivered(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: MarkDeliveredDto,
  ) {
    if (!client.user) return;

    try {
      const idsToMark = payload.clientMessageIds
        ? payload.clientMessageIds
        : payload.clientMessageId
          ? [payload.clientMessageId]
          : [];
      if (idsToMark.length === 0) return;

      await this.chatService.markMessagesDelivered(
        client.user.userId,
        payload.chatRoomId,
        idsToMark,
      );

      // Same as the REST path (emitDelivered): the room, except every socket
      // of the receiver, so their other devices get no echo.
      this.emitDelivered(payload.chatRoomId, idsToMark, client.user.userId);
      this.logger.log(
        `${idsToMark.length} message(s) delivered to ${client.user.userId} in room ${payload.chatRoomId}`,
      );
    } catch (e) {
      console.error('🛡️ Mark Delivered Error:', (e as Error).message);
    }
  }

  /**
   * Marks messages as read (2 blue ticks).
   */
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('markRead')
  async handleMarkRead(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: MarkReadDto,
  ) {
    if (!client.user) return;

    try {
      const idsToMark = payload.clientMessageIds
        ? payload.clientMessageIds
        : payload.clientMessageId
          ? [payload.clientMessageId]
          : [];
      if (idsToMark.length === 0) return;

      const counts = await this.chatService.markMessagesRead(
        client.user.userId,
        payload.chatRoomId,
        idsToMark,
      );

      // The room, except every socket of the reader (no echo to their other
      // devices).
      this.server
        .to(payload.chatRoomId)
        .except(`user:${client.user.userId}`)
        .emit('messageRead', {
          chatRoomId: payload.chatRoomId,
          clientMessageIds: idsToMark,
          readBy: client.user.userId,
          ...(counts.readByCount !== undefined && {
            readByCount: counts.readByCount,
            participantCount: counts.participantCount,
          }),
        });

      this.logger.log(
        `${idsToMark.length} message(s) read by ${client.user.userId} in room ${payload.chatRoomId}`,
      );
    } catch (e) {
      console.error('🛡️ Mark Read Error:', (e as Error).message);
    }
  }

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('deleteForEveryone')
  async handleDeleteForEveryone(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: DeleteForEveryoneDto,
  ) {
    if (!client.user) return;

    try {
      const deleted = await this.chatService.deleteForEveryone(
        client.user.userId,
        payload.clientMessageId,
      );

      if (!deleted) {
        // Not the sender, past the delete window, or already deleted. Tell the
        // sender so it can undo its optimistic local delete.
        client.emit('messageDeleteFailed', {
          clientMessageId: payload.clientMessageId,
          reason: 'not_allowed',
        });
        return;
      }

      // Route by the room stored on the message: the client may not send
      // chatRoomId, and must not be trusted to name the room.
      this.emitMessageDeleted(deleted.chatRoomId, payload.clientMessageId);
    } catch (e) {
      this.logger.error(`Delete For Everyone Error: ${(e as Error).message}`);
      client.emit('messageDeleteFailed', {
        clientMessageId: payload.clientMessageId,
        reason: 'server_error',
      });
    }
  }

  // --- Call Signaling Events ---

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('requestCall')
  async handleRequestCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: RequestCallDto,
  ) {
    if (!client.user) return;
    const { userId: callerId, phoneNumber } = client.user;
    const refuse = (reason: string) => {
      client.emit('callError', { reason });
      this.logger.log(`[Call] Call of ${callerId} refused: ${reason}`);
    };
    const request = Symbol('requestCall');
    this.callRequests.set(callerId, request);

    try {
      if (!(await this.mayPlaceCall(callerId))) {
        refuse('too_many_calls');
        return;
      }
      const caller = await this.usersService.findById(callerId);
      if (!caller) throw new Error('Caller not found');
      const targetUser = await this.usersService.lookUpPhoneNumber(
        callerId,
        payload.targetUserId,
      );
      if (!targetUser) {
        refuse('user_not_found');
        return;
      }

      const targetId = targetUser._id.toString();
      const online = await this.isOnline(targetId);
      if (!online && !(await this.callPush.canRing(targetId))) {
        refuse('target_offline');
        return;
      }
      // After a block the caller learns nothing about the other person. It
      // rings for them, as with anybody who does not answer.
      const blocked = await this.chatService.isBlockedBetween(
        callerId,
        targetId,
      );
      const callerAvatarUrl = await this.callerPhoto(
        targetId,
        callerId,
        caller.avatarUrl,
      );
      // The caller hung up or left while the server looked all this up.
      if (client.disconnected) return;
      if (this.callRequests.get(callerId) !== request) return;

      // The app has one call at a time, so a new one ends the one before.
      this.cancelPendingCall(callerId, 'caller_canceled');
      // No `await` from here to `set`, or two callers could both get through.
      if (!blocked && (targetId === callerId || this.isBusy(targetId))) {
        refuse('target_busy');
        return;
      }
      const call: PendingCall = {
        targetId: blocked ? null : targetId,
        callerSocketId: client.id,
        invite: {
          callId: randomUUID(),
          callerId: phoneNumber,
          callerName: caller.name?.trim() || phoneNumber,
          callerAvatarUrl,
          isVideo: payload.isVideo,
        },
        timer: setTimeout(
          () => this.endUnansweredCall(callerId),
          CHAT_CONFIG.CALL_RING_MS,
        ),
        endsAt: Date.now() + CHAT_CONFIG.CALL_RING_MS,
        pushed: Promise.resolve(false),
      };
      this.pendingCalls.set(callerId, call);
      this.logger.log(`[Call] Call requested from ${callerId} to ${targetId}`);
      if (blocked) return;

      // Rings on every device of the target; the one that answers wins
      // (handleAcceptCall tells the others). The push goes out for every call,
      // because an app in the background can look online while it sleeps.
      this.emitToUser(targetId, 'incomingCall', this.inviteTo(call));
      call.pushed = this.callPush
        .ring(targetId, this.inviteTo(call))
        .catch((err: Error) => {
          this.logger.warn(`[Call] call push failed: ${err.message}`);
          return false;
        });
      if (online || (await call.pushed)) return;

      // Neither a socket nor a push got through, so nothing rings.
      if (this.pendingCalls.get(callerId) !== call) return;
      if (await this.isOnline(targetId)) return;
      this.takePendingCall(callerId);
      refuse('target_offline');
    } catch (e) {
      this.logger.warn(`[Call] requestCall error: ${(e as Error).message}`);
      // Without an answer the caller would hear it ring for nothing.
      client.emit('callError', { reason: 'call_failed' });
    } finally {
      if (this.callRequests.get(callerId) === request) {
        this.callRequests.delete(callerId);
      }
    }
  }

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('acceptCall')
  async handleAcceptCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: AcceptCallDto,
  ) {
    if (!client.user) return;

    // payload.callerId from frontend is currently the phone number due to incomingCall payload structure
    const callerUser = await this.usersService.findByPhoneNumber(
      payload.callerId,
    );
    if (!callerUser) {
      client.emit('callError', { reason: 'caller_not_found' });
      return;
    }

    const callerDbId = callerUser._id.toString();
    const receiverDbId = client.user.userId;

    const alreadyAccepted = this.activeCalls.get(receiverDbId) === callerDbId;
    const pending = alreadyAccepted
      ? undefined
      : this.pendingCalls.get(callerDbId);
    if (alreadyAccepted && this.callSockets.get(receiverDbId) !== client.id) {
      // Another device of the receiver answered first. Two devices with the
      // same LiveKit identity would kick each other out of the room.
      client.emit('callEnded', { reason: 'answered_elsewhere' });
      return;
    }
    if (!alreadyAccepted && pending?.targetId !== receiverDbId) {
      // The caller hung up or dropped before the answer, and the receiver's
      // devices were told so (callEnded): there is no call to join.
      client.emit('callEnded', { reason: 'caller_canceled' });
      return;
    }
    // A repeated accept from the answering socket gets fresh tokens, as before.
    const callerSocketId =
      pending?.callerSocketId ?? this.callSockets.get(callerDbId);

    // Call is being answered — no longer pending.
    if (pending) this.takePendingCall(callerDbId);

    // A grace timer left over from an earlier call must not end this one.
    this.cancelCallGrace(callerDbId);
    this.cancelCallGrace(receiverDbId);

    // Establish active call link (bidirectional), on the two sockets in it.
    this.activeCalls.set(callerDbId, receiverDbId);
    this.activeCalls.set(receiverDbId, callerDbId);
    if (callerSocketId) this.callSockets.set(callerDbId, callerSocketId);
    this.callSockets.set(receiverDbId, client.id);

    // Generate a unique room name for the call
    const roomName = `call_${callerDbId}_${receiverDbId}`;
    const livekitUrl = this.configService.get<string>('LIVEKIT_WS_URL');

    if (callerSocketId) {
      // Notify the caller's socket that placed the call (a socket id is also
      // a room, reached on any instance). Their other devices never rang.
      this.server.to(callerSocketId).emit('callAccepted', {
        receiverId: receiverDbId,
        roomName,
        livekitUrl,
        livekitToken: await this.callToken(callerDbId, roomName),
      });
    }

    // Notify receiver
    client.emit('callAccepted', {
      callerId: payload.callerId, // return the original callerId passed
      roomName,
      livekitUrl,
      livekitToken: await this.callToken(receiverDbId, roomName),
    });

    // The receiver's other devices are still ringing: stop them.
    if (pending) {
      const reason = 'answered_elsewhere';
      this.server
        .to(`user:${receiverDbId}`)
        .except(client.id)
        .emit('callEnded', { callId: pending.invite.callId, reason });
      this.stopClosedApps(pending, reason);
    }

    this.logger.log(
      `[Call] User ${receiverDbId} accepted call from ${callerDbId}. Room: ${roomName}`,
    );
  }

  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @SubscribeMessage('rejectCall')
  async handleRejectCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: RejectCallDto,
  ) {
    if (!client.user) return;

    const callerUser = await this.usersService.findByPhoneNumber(
      payload.callerId,
    );
    if (!callerUser) return;

    // Call was declined — clear the pending entry, if it is a call to us.
    const callerId = callerUser._id.toString();
    const pending = this.pendingCalls.get(callerId);
    if (pending?.targetId !== client.user.userId) return;
    this.endDeclinedCall(callerId, pending, client.id);
  }

  /**
   * [userId] declined a call on a phone whose app is closed. False when the
   * call does not ring (any more) for them.
   */
  declineCall(userId: string, callId: string): boolean {
    for (const [callerId, call] of this.pendingCalls) {
      if (call.targetId === userId && call.invite.callId === callId) {
        this.endDeclinedCall(callerId, call);
        return true;
      }
    }
    return false;
  }

  /** Tells the caller, and stops the other devices of the person who declined. */
  private endDeclinedCall(
    callerId: string,
    call: PendingCall,
    declinedOnSocketId?: string,
  ): void {
    const userId = call.targetId;
    if (!userId) return;
    this.takePendingCall(callerId);

    // Only the caller's socket that placed the call.
    this.server
      .to(call.callerSocketId)
      .emit('callRejected', { receiverId: userId });
    const reason = 'declined_elsewhere';
    const phones = this.server.to(`user:${userId}`);
    (declinedOnSocketId ? phones.except(declinedOnSocketId) : phones).emit(
      'callEnded',
      { callId: call.invite.callId, reason },
    );
    this.stopClosedApps(call, reason);
    this.logger.log(`[Call] User ${userId} rejected call from ${callerId}`);
  }

  @SubscribeMessage('endCall')
  handleEndCall(@ConnectedSocket() client: AuthenticatedSocket) {
    if (!client.user) return;

    const userId = client.user.userId;
    this.callRequests.delete(userId);
    const partnerId = this.activeCalls.get(userId);

    if (partnerId) {
      // Every device of the partner: the app ignores it where no call runs.
      this.emitToUser(partnerId, 'callEnded', { reason: 'user_ended' });

      // Clean up maps
      this.clearCall(userId, partnerId);

      this.logger.log(`[Call] Call ended between ${userId} and ${partnerId}`);
      return;
    }

    // Pre-answer cancel: the caller hung up before the callee accepted, so there
    // is no activeCalls link yet. Notify the pending callee so it stops ringing.
    if (this.cancelPendingCall(userId, 'caller_canceled')) {
      this.logger.log(`[Call] User ${userId} canceled the call`);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Group Call Signaling (T044–T050)
  // ─────────────────────────────────────────────────────────────────────────────

  /** T045 — Caller initiates a group call; fans out to all online room members. */
  @SubscribeMessage('requestGroupCall')
  async handleRequestGroupCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { chatRoomId: string; isVideo: boolean },
  ) {
    if (!client.user) return;
    const { chatRoomId, isVideo } = payload;

    const isMember = await this.chatRoomsRepository.isRoomMember(
      client.user.userId,
      chatRoomId,
    );
    const room = isMember
      ? await this.chatRoomsRepository.findById(chatRoomId)
      : null;
    if (!room) {
      client.emit('callError', { reason: 'not_a_participant' });
      return;
    }
    if (!(await this.mayPlaceCall(client.user.userId))) {
      client.emit('callError', { reason: 'too_many_calls' });
      return;
    }

    // T087: Register caller in activeGroupCalls with full tracking object
    const startedAt = new Date();
    const isNewCall = !this.activeGroupCalls.has(chatRoomId);
    if (isNewCall) {
      this.activeGroupCalls.set(chatRoomId, {
        participants: new Set(),
        recorders: new Set(),
        startedAt,
        isVideo,
      });
    }
    this.activeGroupCalls.get(chatRoomId)!.participants.add(client.user.userId);
    this.groupCallSockets.set(client.user.userId, client.id);

    const caller = await this.usersService.findById(client.user.userId);
    const callerName = caller?.phoneNumber ?? client.user.phoneNumber;

    // Fan-out incomingGroupCall to all online participants except the caller.
    // T088: Also broadcast groupCallActive to ALL room members (including caller)
    //       so the Join Call AppBar pill can appear for everyone (FR-038).
    const groupCallActivePayload = {
      chatRoomId,
      callerId: client.user.userId,
      callerName,
      isVideo,
      participantCount: 1,
      startedAt: startedAt.toISOString(),
    };

    // Every device of each member (offline members have no sockets to reach).
    for (const participantId of room.participants) {
      const id = participantId.toString();

      if (id !== client.user.userId) {
        this.emitToUser(id, 'incomingGroupCall', {
          chatRoomId,
          callerUserId: client.user.userId,
          callerName,
          groupName: room.name ?? '',
          isVideo,
          currentParticipantCount: 1,
        });
      }
      // groupCallActive to everyone including caller (FR-038)
      this.emitToUser(id, 'groupCallActive', groupCallActivePayload);
    }
    if (isNewCall) {
      const memberIds = room.participants
        .map((id) => id.toString())
        .filter((id) => id !== client.user!.userId);
      void this.notifyGroupCall(
        memberIds,
        chatRoomId,
        room.name || callerName,
        caller?.name?.trim() || callerName,
      );
    }

    // Issue a LiveKit token for the caller so they can join the room immediately.
    // Other participants join via acceptGroupCall — the caller joins right away.
    const livekitUrl = this.configService.get<string>('LIVEKIT_WS_URL');
    const livekitToken = await this.callToken(
      client.user.userId,
      chatRoomId,
      client.user.phoneNumber,
    );

    client.emit('callAccepted', {
      chatRoomId,
      livekitUrl,
      livekitToken,
      currentParticipants: [client.user.userId],
      currentRecorders: [],
    });

    this.logger.log(
      `[GroupCall] requestGroupCall room=${chatRoomId} by ${client.user.userId}`,
    );
  }

  /**
   * Tells the members who do not have the app open that a group call started.
   * Their phones do not ring as for a 1-to-1 call: they show a notification
   * that opens the chat, where the "Join call" button is.
   */
  private async notifyGroupCall(
    memberIds: string[],
    chatRoomId: string,
    groupName: string,
    callerName: string,
  ): Promise<void> {
    await Promise.all(
      memberIds.map(async (id) => {
        if (await this.hasForegroundSocket(id)) return;
        await this.pushService.sendToUser(
          id,
          {
            type: 'groupCall',
            data: { roomId: chatRoomId, chatRoomId },
            render: (locale) => ({
              title: groupName,
              body:
                locale === 'ar'
                  ? `مكالمة جماعية من ${callerName}`
                  : `Group call from ${callerName}`,
            }),
            threadId: chatRoomId,
            androidChannelId: 'ciro_chat_messages',
          },
          { audience: 'phone', category: 'calls' },
        );
      }),
    ).catch((err: Error) =>
      this.logger.warn(`[GroupCall] push failed: ${err.message}`),
    );
  }

  /** T046 — Invited member accepts; receives LiveKit token + participant list. */
  @SubscribeMessage('acceptGroupCall')
  async handleAcceptGroupCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { chatRoomId: string },
  ) {
    if (!client.user) return;
    const { chatRoomId } = payload;

    const isMember = await this.chatRoomsRepository.isRoomMember(
      client.user.userId,
      chatRoomId,
    );
    if (!isMember) {
      client.emit('callError', { reason: 'not_a_participant' });
      return;
    }

    const callEntry = this.activeGroupCalls.get(chatRoomId);
    if (!callEntry) {
      client.emit('callError', { reason: 'no_active_group_call' });
      return;
    }

    // FR-027: Hard cap at 32 participants
    if (callEntry.participants.size >= 32) {
      client.emit('callError', { reason: 'group_call_full' });
      return;
    }

    callEntry.participants.add(client.user.userId);
    this.groupCallSockets.set(client.user.userId, client.id);

    // Issue a LiveKit token using the chatRoomId as the LiveKit room name
    const livekitUrl = this.configService.get<string>('LIVEKIT_WS_URL');
    const livekitToken = await this.callToken(
      client.user.userId,
      chatRoomId,
      client.user.phoneNumber,
    );

    // T089: include currentRecorders so late joiners can render the REC banner (RD-5)
    client.emit('callAccepted', {
      chatRoomId,
      livekitUrl,
      livekitToken,
      currentParticipants: Array.from(callEntry.participants),
      currentRecorders: Array.from(callEntry.recorders),
    });

    // Broadcast to existing participants that someone joined
    for (const existingId of callEntry.participants) {
      if (existingId === client.user.userId) continue;
      this.emitToUser(existingId, 'groupCallParticipantJoined', {
        chatRoomId,
        userId: client.user.userId,
        phoneNumber: client.user.phoneNumber,
      });
    }

    this.logger.log(
      `[GroupCall] acceptGroupCall room=${chatRoomId} by ${client.user.userId}`,
    );
  }

  /** T047 — Member declines the invitation; no broadcast to others. */
  @SubscribeMessage('declineGroupCall')
  handleDeclineGroupCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { chatRoomId: string },
  ) {
    if (!client.user) return;
    this.logger.log(
      `[GroupCall] declineGroupCall room=${payload.chatRoomId} by ${client.user.userId}`,
    );
    // No broadcast required; caller doesn't get notified on individual declines
  }

  /** T048 — Participant leaves; broadcasts to remaining; ends call if only one left. */
  @SubscribeMessage('leaveGroupCall')
  handleLeaveGroupCall(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: { chatRoomId: string },
  ) {
    if (!client.user) return;
    this._handleGroupCallLeave(payload.chatRoomId, client.user.userId);
  }

  /** T049/T091 — Recording state change; broadcasts to all participants (includes hasVideo). */
  @SubscribeMessage('groupCallRecordingStateChanged')
  handleGroupCallRecordingStateChanged(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody()
    payload: { chatRoomId: string; isRecording: boolean; hasVideo?: boolean },
  ) {
    if (!client.user) return;
    const { chatRoomId, isRecording, hasVideo = false } = payload;
    const callEntry = this.activeGroupCalls.get(chatRoomId);
    // Only someone in the call can say that they record it.
    if (!callEntry?.participants.has(client.user.userId)) return;

    // T087: maintain recorders set
    if (isRecording) {
      callEntry.recorders.add(client.user.userId);
    } else {
      callEntry.recorders.delete(client.user.userId);
    }

    // T091: forward hasVideo so recipients can show the correct recording type banner
    for (const userId of callEntry.participants) {
      this.emitToUser(userId, 'groupCallRecordingStateChanged', {
        chatRoomId,
        isRecording,
        hasVideo,
        recorderId: client.user.userId,
      });
    }
  }

  /** Shared leave logic used by both the explicit leaveGroupCall event and handleDisconnect. */
  private _handleGroupCallLeave(chatRoomId: string, userId: string): void {
    const callEntry = this.activeGroupCalls.get(chatRoomId);
    if (!callEntry || !callEntry.participants.has(userId)) return;

    callEntry.participants.delete(userId);
    callEntry.recorders.delete(userId);
    this.groupCallSockets.delete(userId);

    // Notify remaining participants (the app ignores it where no group call runs)
    for (const remainingId of callEntry.participants) {
      this.emitToUser(remainingId, 'groupCallParticipantLeft', {
        chatRoomId,
        userId,
      });
    }

    // FR-026 / T089: If only one participant left, end the call for them;
    //   then broadcast groupCallEnded to ALL room members (FR-038).
    if (callEntry.participants.size === 1) {
      const lastId = callEntry.participants.values().next().value as string;
      this.emitToUser(lastId, 'callEnded', {
        chatRoomId,
        reason: 'last-participant',
      });
      this.groupCallSockets.delete(lastId);
      this.activeGroupCalls.delete(chatRoomId);
      // Broadcast groupCallEnded to the entire room channel (FR-038)
      this.server.to(chatRoomId).emit('groupCallEnded', {
        chatRoomId,
        reason: 'last-participant',
      });
    } else if (callEntry.participants.size === 0) {
      this.activeGroupCalls.delete(chatRoomId);
      this.server.to(chatRoomId).emit('groupCallEnded', {
        chatRoomId,
        reason: 'abandoned',
      });
    }

    this.logger.log(
      `[GroupCall] ${userId} left group call room=${chatRoomId}. Remaining: ${callEntry.participants.size}`,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Screen Share (T004 / FR-012)
  // ─────────────────────────────────────────────────────────────────────────────

  /** T004 — Single-sharer enforcement via Redis NX lock. */
  @SubscribeMessage('screenShareStateChanged')
  async handleScreenShareStateChanged(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody()
    payload: {
      chatRoomId: string;
      userName: string;
      isSharing: boolean;
      withAudio: boolean;
    },
  ) {
    if (!client.user) return;
    const { chatRoomId, userName, isSharing, withAudio } = payload;
    // The app also sends a userId. The sharer is always the socket's own user.
    const { userId } = client.user;
    if (!(await this.chatRoomsRepository.isRoomMember(userId, chatRoomId))) {
      return;
    }

    const lockKey = `screenshare:active:${chatRoomId}`;

    if (isSharing) {
      // Attempt to acquire the lock: SET NX with 6-hour TTL
      const result = await this.redis.set(lockKey, userId, 'EX', 21600, 'NX');

      if (result === 'OK') {
        // Lock acquired — re-broadcast to other sockets and ACK emitter
        this.userScreenShares.set(userId, chatRoomId);
        client.broadcast.to(chatRoomId).emit('screenShareStateChanged', {
          chatRoomId,
          userId,
          userName,
          isSharing,
          withAudio,
        });
        client.emit('screenShareAccepted', { chatRoomId });
        this.logger.log(
          `[ScreenShare] ${userId} started sharing in room ${chatRoomId}`,
        );
      } else {
        // Lock conflict — inform only the rejected emitter (FR-012)
        const activeSharerUserId = (await this.redis.get(lockKey)) ?? '';
        const activeSharer = activeSharerUserId
          ? await this.usersService.findById(activeSharerUserId)
          : null;
        const activeSharerName: string =
          activeSharer?.name ?? activeSharer?.phoneNumber ?? '';
        client.emit('screenShareRejected', {
          chatRoomId,
          activeSharerUserId,
          activeSharerName,
          reason: 'another_user_sharing',
        });
        this.logger.log(
          `[ScreenShare] Conflict: ${userId} tried to share in room ${chatRoomId}, blocked by ${activeSharerUserId}`,
        );
      }
    } else {
      // Stop share — verify ownership before releasing lock
      const currentSharer = await this.redis.get(lockKey);
      if (currentSharer === userId) {
        await this.redis.del(lockKey);
        this.userScreenShares.delete(userId);
        client.broadcast.to(chatRoomId).emit('screenShareStateChanged', {
          chatRoomId,
          userId,
          userName,
          isSharing,
          withAudio,
        });
        this.logger.log(
          `[ScreenShare] ${userId} stopped sharing in room ${chatRoomId}`,
        );
      }
    }
  }

  /** T005 — Release screen share lock and broadcast stop on disconnect. */
  private async _handleScreenShareDisconnect(userId: string): Promise<void> {
    const chatRoomId = this.userScreenShares.get(userId);
    if (!chatRoomId) return;

    const lockKey = `screenshare:active:${chatRoomId}`;
    const currentSharer = await this.redis.get(lockKey);
    if (currentSharer === userId) {
      await this.redis.del(lockKey);
      this.server.to(chatRoomId).emit('screenShareStateChanged', {
        chatRoomId,
        userId,
        userName: '',
        isSharing: false,
        withAudio: false,
      });
      this.logger.log(
        `[ScreenShare] Zombie lock cleared for ${userId} in room ${chatRoomId} (disconnect)`,
      );
    }
    this.userScreenShares.delete(userId);
  }

  /**
   * Takes every open socket of [userId] out of [roomId], on every instance,
   * and takes them out of its group call. Called when they leave a group or
   * are removed from it: without this they would keep receiving its live
   * messages until they reconnect, and hear the call until it ends.
   */
  async removeFromRoom(userId: string, roomId: string): Promise<void> {
    this.server.in(`user:${userId}`).socketsLeave(roomId);
    const cached = this.userRoomIds.get(userId);
    if (cached) {
      this.userRoomIds.set(
        userId,
        cached.filter((id) => id !== roomId),
      );
    }

    if (!this.activeGroupCalls.get(roomId)?.participants.has(userId)) return;
    this._handleGroupCallLeave(roomId, userId);
    try {
      await new RoomServiceClient(
        this.configService.getOrThrow<string>('LIVEKIT_WS_URL'),
        this.configService.get<string>('LIVEKIT_API_KEY'),
        this.configService.get<string>('LIVEKIT_API_SECRET'),
      ).removeParticipant(roomId, userId);
    } catch (err) {
      this.logger.warn(
        `[GroupCall] could not disconnect ${userId} from room=${roomId}: ${(err as Error).message}`,
      );
    }
  }

  /** Tells everybody in the room to empty their copy of a message. */
  emitMessageDeleted(chatRoomId: string, clientMessageId?: string): void {
    this.server
      .to(chatRoomId)
      .emit('messageDeleted', { clientMessageId, chatRoomId });
  }

  /** Broadcasts a room-level update to all connected participants. */
  broadcastRoomUpdated(roomId: string, data: Record<string, unknown>): void {
    this.server.to(roomId).emit('chatRoomUpdated', data);
  }

  /**
   * Tells the room that [deliveredTo] received these messages. Used by
   * `POST /chat/messages/delivered`, which the app calls from its background
   * push handler when it has no socket. Same payload as the `markDelivered`
   * socket path; the receiver's own sockets are left out, as there.
   */
  emitDelivered(
    chatRoomId: string,
    clientMessageIds: string[],
    deliveredTo: string,
  ): void {
    this.server
      .to(chatRoomId)
      .except(`user:${deliveredTo}`)
      .emit('messageDelivered', { chatRoomId, clientMessageIds, deliveredTo });
  }

  /**
   * Notifies each user in [userIds] that a new chat room (group) has been
   * created and they are a participant. Each connected socket also joins
   * the new Socket.IO room so subsequent messages arrive immediately.
   */
  async broadcastNewChatRoom(
    userIds: string[],
    roomId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    for (const userId of userIds) {
      const personal = `user:${userId}`;
      // Subscribe every currently-connected socket of this user to the new room
      const sockets = await this.server.in(personal).fetchSockets();
      for (const s of sockets) {
        s.join(roomId);
      }
      this.server.to(personal).emit('newChatRoom', data);
    }
  }
}
