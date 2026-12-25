import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ChatGateway } from './chat.gateway';
import { JwtService } from '@nestjs/jwt';
import { ChatService } from './chat.service';
import { UsersService } from '../users/users.service';
import { ConfigService } from '@nestjs/config';
import { CallPushService } from '../notifications/call-push.service';
import { PushService } from '../notifications/push.service';
import { ChatRoomsRepository } from './chat-rooms.repository';
import { StatusService } from '../status/status.service';
import { LocationBatchService } from '../map/location-batch.service';
import { CHAT_CONFIG } from './chat.config';
import { PresenceService } from './presence.service';
import { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';

describe('ChatGateway', () => {
  let gateway: ChatGateway;
  let jwtService: jest.Mocked<Partial<JwtService>>;
  let chatService: jest.Mocked<Partial<ChatService>>;
  let statusService: jest.Mocked<Partial<StatusService>>;
  let locationBatchService: jest.Mocked<Partial<LocationBatchService>>;

  const mockSocket = {
    id: 'test-socket-id',
    handshake: {
      headers: { authorization: 'Bearer test-token' },
      auth: { token: 'test-token' },
      query: {},
    },
    user: { userId: 'user-123', phoneNumber: '+123' },
    // Set by the handshake middleware (ws-auth.middleware.ts) in production.
    data: { user: { userId: 'user-123', phoneNumber: '+123' } },
    disconnect: jest.fn(),
    join: jest.fn(),
    emit: jest.fn(),
    to: jest.fn().mockReturnThis(),
  } as any;

  /** Sockets `server.in(room).fetchSockets()` returns (all rooms alike). */
  const fetchSockets = jest.fn().mockResolvedValue([]);
  const mockServer = {
    to: jest.fn().mockReturnThis(),
    except: jest.fn().mockReturnThis(),
    emit: jest.fn(),
    in: jest.fn(() => ({ fetchSockets, socketsLeave })),
  } as any;

  const deleteForEveryone = jest.fn();

  /** In-memory stand-in for the Redis socket sets (presence.service.ts). */
  function makePresence() {
    const sockets = new Map<string, Set<string>>();
    return {
      connect: jest.fn((userId: string, socketId: string) => {
        const set = sockets.get(userId) ?? new Set<string>();
        set.add(socketId);
        sockets.set(userId, set);
        return Promise.resolve(set.size === 1);
      }),
      disconnect: jest.fn((userId: string, socketId: string) => {
        const set = sockets.get(userId);
        set?.delete(socketId);
        return Promise.resolve(set?.size ?? 0);
      }),
      count: jest.fn((userId: string) =>
        Promise.resolve(sockets.get(userId)?.size ?? 0),
      ),
    };
  }
  let presence: ReturnType<typeof makePresence>;
  const authSessions = { isActive: jest.fn().mockResolvedValue(true) };
  const wsSessions = { attach: jest.fn(), disconnectSession: jest.fn() };
  let updateOnlineStatus: jest.Mock;
  const server = mockServer as {
    to: jest.Mock;
    except: jest.Mock;
    emit: jest.Mock;
    in: jest.Mock;
  };
  const usersMock = {
    findById: jest.fn(),
    findByPhoneNumber: jest.fn(),
    lookUpPhoneNumber: jest.fn(),
  };
  const configGet = jest.fn();
  const notifyOfflineUser = jest.fn();
  const sendToUser = jest.fn();
  const callPush = {
    canRing: jest.fn(),
    ring: jest.fn(),
    stopRinging: jest.fn(),
  };
  const findRoomById = jest.fn();
  const isRoomMember = jest.fn();
  const socketsLeave = jest.fn();

  beforeEach(async () => {
    updateOnlineStatus = jest.fn().mockResolvedValue(undefined);
    fetchSockets.mockReset().mockResolvedValue([]);
    usersMock.findById.mockReset();
    usersMock.findByPhoneNumber.mockReset();
    configGet.mockReset();
    notifyOfflineUser.mockReset().mockResolvedValue(undefined);
    sendToUser.mockReset().mockResolvedValue(undefined);
    // By default nobody has a phone that rings with the app closed.
    callPush.canRing.mockReset().mockResolvedValue(false);
    callPush.ring.mockReset().mockResolvedValue(false);
    callPush.stopRinging.mockReset().mockResolvedValue(undefined);
    findRoomById.mockReset();
    isRoomMember.mockReset().mockResolvedValue(true);
    socketsLeave.mockReset();
    jwtService = {
      verifyAsync: jest
        .fn()
        .mockResolvedValue({ sub: 'user-123', phoneNumber: '+123' }),
    };
    chatService = {
      saveMessage: jest.fn().mockResolvedValue({ _id: 'msg-123' }),
      getUserRoomsForSocket: jest.fn().mockResolvedValue([]),
      isBlockedBetween: jest.fn().mockResolvedValue(false),
      deleteForEveryone,
    };
    statusService = {
      createStatus: jest.fn(),
      recordView: jest.fn().mockResolvedValue(undefined),
    };
    locationBatchService = {
      onFlush: jest.fn(),
      enqueue: jest.fn(),
      cancel: jest.fn(),
    };
    presence = makePresence();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChatGateway,
        { provide: JwtService, useValue: jwtService },
        { provide: ChatService, useValue: chatService },
        {
          provide: UsersService,
          useValue: {
            updateOnlineStatus,
            updateLocation: jest.fn().mockResolvedValue(new Date()),
            isGhostMode: jest.fn().mockResolvedValue(false),
            ...usersMock,
          },
        },
        { provide: ConfigService, useValue: { get: configGet } },
        {
          provide: PushService,
          useValue: { notifyOfflineUser, sendToUser },
        },
        { provide: CallPushService, useValue: callPush },
        {
          provide: ChatRoomsRepository,
          useValue: { findById: findRoomById, isRoomMember },
        },
        {
          provide: 'REDIS_CLIENT',
          useValue: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
        },
        { provide: StatusService, useValue: statusService },
        { provide: LocationBatchService, useValue: locationBatchService },
        { provide: PresenceService, useValue: presence },
        { provide: AuthSessionsRepository, useValue: authSessions },
        { provide: WsSessionsService, useValue: wsSessions },
      ],
    }).compile();

    gateway = module.get<ChatGateway>(ChatGateway);
    gateway.server = mockServer;
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  describe('emitToUser (026)', () => {
    it('emits to the personal user room', () => {
      mockServer.to.mockClear();
      mockServer.emit.mockClear();
      gateway.emitToUser('user-9', 'allowanceUpdated', { rev: 3 });
      expect(mockServer.to).toHaveBeenCalledWith('user:user-9');
      expect(mockServer.emit).toHaveBeenCalledWith('allowanceUpdated', {
        rev: 3,
      });
    });

    it('logs and swallows emit errors', () => {
      const failing = {
        to: jest.fn(() => {
          throw new Error('adapter down');
        }),
      } as any;
      gateway.server = failing;
      expect(() => gateway.emitToUser('user-9', 'x', {})).not.toThrow();
      gateway.server = mockServer;
    });
  });

  describe('emitDelivered (Run 6)', () => {
    it('sends messageDelivered to the room, except the receiver', () => {
      const emit = jest.fn();
      const except = jest.fn().mockReturnValue({ emit });
      const to = jest.fn().mockReturnValue({ except });
      gateway.server = { to } as never;

      gateway.emitDelivered('room-1', ['c1', 'c2'], 'receiver-1');

      expect(to).toHaveBeenCalledWith('room-1');
      expect(except).toHaveBeenCalledWith('user:receiver-1');
      expect(emit).toHaveBeenCalledWith('messageDelivered', {
        chatRoomId: 'room-1',
        clientMessageIds: ['c1', 'c2'],
        deliveredTo: 'receiver-1',
      });
      gateway.server = server as never;
    });
  });

  describe('afterInit', () => {
    it('installs the handshake auth middleware on the server', () => {
      const use = jest.fn();
      const io = { use } as never;
      gateway.afterInit(io);
      expect(use).toHaveBeenCalledTimes(1);
      expect(wsSessions.attach).toHaveBeenCalledWith(io);
    });
  });

  describe('handleConnection', () => {
    it('takes the user the handshake middleware attached, without re-verifying', async () => {
      mockSocket.user = undefined;
      await gateway.handleConnection(mockSocket);
      expect(jwtService.verifyAsync).not.toHaveBeenCalled();
      expect(mockSocket.user).toEqual({
        userId: 'user-123',
        phoneNumber: '+123',
      });
    });

    it('disconnects a socket that has no authenticated user', async () => {
      const anonymous = {
        ...mockSocket,
        user: undefined,
        data: {},
        disconnect: jest.fn(),
      };
      await gateway.handleConnection(anonymous);
      expect(anonymous.disconnect).toHaveBeenCalled();
      expect(chatService.getUserRoomsForSocket).not.toHaveBeenCalled();
    });
  });

  describe('presence across sockets (Run 5)', () => {
    const grace = CHAT_CONFIG.PRESENCE_OFFLINE_GRACE_MS;

    function makeSocket(id: string) {
      return {
        id,
        handshake: { headers: {}, auth: {}, query: {} },
        data: { user: { userId: 'u1', phoneNumber: '+1' } },
        join: jest.fn(),
        emit: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        disconnect: jest.fn(),
      } as never as Parameters<ChatGateway['handleConnection']>[0];
    }

    beforeEach(() => {
      jest.useFakeTimers();
      (chatService.getUserRoomsForSocket as jest.Mock).mockResolvedValue([
        { _id: 'room-1' },
      ]);
      server.to.mockClear();
      server.emit.mockClear();
    });

    afterEach(() => {
      gateway.onModuleDestroy();
      jest.useRealTimers();
    });

    it('writes "online" only for the first socket of a user', async () => {
      await gateway.handleConnection(makeSocket('a'));
      await gateway.handleConnection(makeSocket('b'));

      expect(updateOnlineStatus).toHaveBeenCalledTimes(1);
      expect(updateOnlineStatus).toHaveBeenCalledWith('u1', true);
    });

    it('stays online when one of two sockets closes', async () => {
      const a = makeSocket('a');
      await gateway.handleConnection(a);
      await gateway.handleConnection(makeSocket('b'));
      await gateway.handleDisconnect(a);
      await jest.advanceTimersByTimeAsync(grace);

      expect(updateOnlineStatus).not.toHaveBeenCalledWith('u1', false);
    });

    it('shows the user offline only after the last socket is gone for the grace period', async () => {
      const a = makeSocket('a');
      await gateway.handleConnection(a);
      await gateway.handleDisconnect(a);

      expect(updateOnlineStatus).not.toHaveBeenCalledWith('u1', false);

      await jest.advanceTimersByTimeAsync(grace);

      expect(updateOnlineStatus).toHaveBeenCalledWith('u1', false);
      expect(server.to).toHaveBeenCalledWith('room-1');
      expect(server.emit).toHaveBeenCalledWith('userStatus', {
        userId: 'u1',
        isOnline: false,
      });
    });

    it('a quick reconnect neither flips offline nor writes "online" again', async () => {
      const a = makeSocket('a');
      await gateway.handleConnection(a);
      await gateway.handleDisconnect(a);
      await jest.advanceTimersByTimeAsync(grace - 1000);
      await gateway.handleConnection(makeSocket('b'));
      await jest.advanceTimersByTimeAsync(grace);

      expect(updateOnlineStatus).toHaveBeenCalledTimes(1);
      expect(updateOnlineStatus).toHaveBeenCalledWith('u1', true);
    });

    describe('"last seen" privacy setting', () => {
      let reader: {
        audienceOf: jest.Mock;
        contactIdsAmong: jest.Mock;
        blockedEitherWay: jest.Mock;
      };
      let getRoomPartnerIds: jest.Mock;

      beforeEach(() => {
        reader = {
          audienceOf: jest.fn(),
          contactIdsAmong: jest.fn().mockResolvedValue(new Set(['p1'])),
          blockedEitherWay: jest.fn().mockResolvedValue(new Set()),
        };
        getRoomPartnerIds = jest.fn().mockResolvedValue(['p1', 'p2']);
        const g = gateway as unknown as {
          settingsReader: unknown;
          chatRoomsRepository: Record<string, unknown>;
        };
        g.settingsReader = reader;
        g.chatRoomsRepository.getRoomPartnerIds = getRoomPartnerIds;
      });

      it('"nobody": sends no userStatus at all', async () => {
        reader.audienceOf.mockResolvedValue('nobody');
        const a = makeSocket('a');
        await gateway.handleConnection(a);
        await gateway.handleDisconnect(a);
        await jest.advanceTimersByTimeAsync(grace);

        expect(updateOnlineStatus).toHaveBeenCalledWith('u1', false);
        expect(server.emit).not.toHaveBeenCalledWith(
          'userStatus',
          expect.anything(),
        );
      });

      it('"contacts": sends userStatus only to room partners in the address book', async () => {
        reader.audienceOf.mockResolvedValue('contacts');
        const a = makeSocket('a');
        await gateway.handleConnection(a);
        server.to.mockClear();
        await gateway.handleDisconnect(a);
        await jest.advanceTimersByTimeAsync(grace);

        expect(reader.audienceOf).toHaveBeenCalledWith('u1', 'lastSeen');
        expect(reader.contactIdsAmong).toHaveBeenCalledWith('u1', ['p1', 'p2']);
        expect(server.to).toHaveBeenCalledWith('user:p1');
        expect(server.to).not.toHaveBeenCalledWith('user:p2');
        expect(server.to).not.toHaveBeenCalledWith('room-1');
        expect(server.emit).toHaveBeenCalledWith('userStatus', {
          userId: 'u1',
          isOnline: false,
        });
      });
    });

    it('a Redis failure on connect does not reject the socket', async () => {
      presence.connect.mockRejectedValueOnce(new Error('redis down'));
      const a = makeSocket('a');

      await gateway.handleConnection(a);

      expect(a.disconnect).not.toHaveBeenCalled();
      expect(updateOnlineStatus).toHaveBeenCalledWith('u1', true);
    });
  });

  describe('1-on-1 call reconnect grace (Run 4)', () => {
    const grace = CHAT_CONFIG.CALL_RECONNECT_GRACE_MS;

    function makeSocket(id: string, userId: string) {
      return {
        id,
        handshake: { headers: {}, auth: {}, query: {} },
        data: { user: { userId, phoneNumber: `+${userId}` } },
        join: jest.fn(),
        emit: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        disconnect: jest.fn(),
      } as never as Parameters<ChatGateway['handleConnection']>[0];
    }

    /** Whether `callEnded { reason }` went to every socket of [userId]. */
    function callEndedSentTo(userId: string, reason: string): boolean {
      const toIndex = server.to.mock.calls.findIndex(
        ([room]) => room === `user:${userId}`,
      );
      return (
        toIndex >= 0 &&
        server.emit.mock.calls.some(
          ([event, body]) =>
            event === 'callEnded' &&
            (body as { reason?: string })?.reason === reason,
        )
      );
    }

    let caller: ReturnType<typeof makeSocket>;
    let receiver: ReturnType<typeof makeSocket>;

    beforeEach(async () => {
      jest.useFakeTimers();
      caller = makeSocket('s-caller', 'caller');
      receiver = makeSocket('s-receiver', 'receiver');
      await gateway.handleConnection(caller);
      await gateway.handleConnection(receiver);
      gateway['activeCalls'].set('caller', 'receiver');
      gateway['activeCalls'].set('receiver', 'caller');
      gateway['callSockets'].set('caller', 's-caller');
      gateway['callSockets'].set('receiver', 's-receiver');
      server.to.mockClear();
      server.emit.mockClear();
    });

    afterEach(() => {
      gateway.onModuleDestroy();
      jest.useRealTimers();
    });

    it('does not end the call the moment a party disconnects', async () => {
      await gateway.handleDisconnect(caller);

      expect(server.emit).not.toHaveBeenCalledWith(
        'callEnded',
        expect.anything(),
      );
      expect(gateway['activeCalls'].get('receiver')).toBe('caller');
    });

    it('keeps the call when the party reconnects within the grace period', async () => {
      await gateway.handleDisconnect(caller);
      jest.advanceTimersByTime(grace - 1000);
      await gateway.handleConnection(makeSocket('s-caller-2', 'caller'));
      jest.advanceTimersByTime(grace);

      expect(server.emit).not.toHaveBeenCalledWith(
        'callEnded',
        expect.anything(),
      );
      expect(gateway['activeCalls'].get('caller')).toBe('receiver');
      expect(gateway['callSockets'].get('caller')).toBe('s-caller-2');
    });

    it('ends the call for every device of the partner once the grace period passes', async () => {
      await gateway.handleDisconnect(caller);
      jest.advanceTimersByTime(grace);

      expect(callEndedSentTo('receiver', 'peer_disconnected')).toBe(true);
      expect(gateway['activeCalls'].has('caller')).toBe(false);
      expect(gateway['activeCalls'].has('receiver')).toBe(false);
      expect(gateway['callSockets'].size).toBe(0);
    });

    it('ignores a stale socket closing after the user already reconnected', async () => {
      await gateway.handleConnection(makeSocket('s-caller-2', 'caller'));
      await gateway.handleDisconnect(caller);
      jest.advanceTimersByTime(grace);

      expect(server.emit).not.toHaveBeenCalledWith(
        'callEnded',
        expect.anything(),
      );
      expect(gateway['activeCalls'].get('caller')).toBe('receiver');
    });

    it('another device of the user closing does not touch the call', async () => {
      // A second phone that was connected before the call started.
      const phone2 = makeSocket('s-caller-phone2', 'caller');
      await gateway.handleConnection(phone2);
      gateway['callSockets'].set('caller', 's-caller');

      await gateway.handleDisconnect(phone2);
      jest.advanceTimersByTime(grace);

      expect(gateway['callGraceTimers'].size).toBe(0);
      expect(gateway['activeCalls'].get('caller')).toBe('receiver');
    });

    it('the call socket dropping ends the call even while another device stays connected', async () => {
      await gateway.handleConnection(makeSocket('s-caller-phone2', 'caller'));
      gateway['callSockets'].set('caller', 's-caller');

      await gateway.handleDisconnect(caller);
      jest.advanceTimersByTime(grace);

      expect(callEndedSentTo('receiver', 'peer_disconnected')).toBe(true);
      expect(gateway['activeCalls'].size).toBe(0);
    });

    it('endCall by the partner cancels the pending grace timer', async () => {
      await gateway.handleDisconnect(caller);
      gateway.handleEndCall(receiver);
      jest.advanceTimersByTime(grace);

      expect(gateway['callGraceTimers'].size).toBe(0);
      expect(gateway['activeCalls'].size).toBe(0);
      expect(callEndedSentTo('caller', 'user_ended')).toBe(true);
    });
  });

  describe('1-on-1 calls across devices', () => {
    function makeSocket(id: string, userId: string) {
      return {
        id,
        handshake: { headers: {}, auth: {}, query: {} },
        data: { user: { userId, phoneNumber: `+${userId}` } },
        join: jest.fn(),
        emit: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        disconnect: jest.fn(),
      } as never as Parameters<ChatGateway['handleConnection']>[0];
    }

    let caller: ReturnType<typeof makeSocket>;
    let phone1: ReturnType<typeof makeSocket>;
    let phone2: ReturnType<typeof makeSocket>;

    beforeEach(async () => {
      configGet.mockImplementation(
        (key: string) =>
          ({
            LIVEKIT_WS_URL: 'wss://livekit.test',
            LIVEKIT_API_KEY: 'test-key',
            LIVEKIT_API_SECRET: 'test-secret-test-secret-test-secret',
          })[key],
      );
      usersMock.findById.mockResolvedValue({ name: 'Caller' });
      const userWith = (phone: string) =>
        Promise.resolve(
          phone === '+caller'
            ? { _id: { toString: () => 'caller' } }
            : phone === '+receiver'
              ? { _id: { toString: () => 'receiver' } }
              : null,
        );
      usersMock.findByPhoneNumber.mockImplementation(userWith);
      usersMock.lookUpPhoneNumber.mockImplementation(
        (_userId: string, phone: string) => userWith(phone),
      );
      caller = makeSocket('s-caller', 'caller');
      phone1 = makeSocket('s-phone1', 'receiver');
      phone2 = makeSocket('s-phone2', 'receiver');
      await gateway.handleConnection(caller);
      await gateway.handleConnection(phone1);
      await gateway.handleConnection(phone2);
      server.to.mockClear();
      server.except.mockClear();
      server.emit.mockClear();
    });

    afterEach(() => gateway.onModuleDestroy());

    async function ring() {
      await gateway.handleRequestCall(caller, {
        targetUserId: '+receiver',
        isVideo: false,
      });
    }

    /** What every socket of the callee got when the call started. */
    const invite = () =>
      server.emit.mock.calls.find(([event]) => event === 'incomingCall')?.[1];

    it('rings every device of the callee', async () => {
      await ring();

      expect(server.to).toHaveBeenCalledWith('user:receiver');
      expect(invite()).toEqual({
        callId: expect.any(String),
        callerId: '+caller',
        callerName: 'Caller',
        callerAvatarUrl: '',
        isVideo: false,
        ringMs: expect.any(Number),
      });
    });

    it('sends the same call as a push, also to someone who is online', async () => {
      await ring();
      expect(callPush.ring).toHaveBeenCalledWith(
        'receiver',
        expect.objectContaining({
          callId: invite().callId,
          callerId: '+caller',
        }),
      );
    });

    it('answers on one device, tells only the calling socket, and stops the other devices', async () => {
      await ring();
      server.to.mockClear();
      server.except.mockClear();
      server.emit.mockClear();

      await gateway.handleAcceptCall(phone1, { callerId: '+caller' });

      expect(server.to).toHaveBeenCalledWith('s-caller');
      expect(server.emit).toHaveBeenCalledWith(
        'callAccepted',
        expect.objectContaining({ receiverId: 'receiver' }),
      );

      expect(phone1.emit).toHaveBeenCalledWith(
        'callAccepted',
        expect.objectContaining({ callerId: '+caller' }),
      );
      expect(server.to).toHaveBeenCalledWith('user:receiver');
      expect(server.except).toHaveBeenCalledWith('s-phone1');
      expect(server.emit).toHaveBeenCalledWith('callEnded', {
        callId: expect.any(String),
        reason: 'answered_elsewhere',
      });
      expect(gateway['callSockets'].get('receiver')).toBe('s-phone1');
      expect(gateway['callSockets'].get('caller')).toBe('s-caller');
    });

    it('a second device answering after the first gets answered_elsewhere', async () => {
      await ring();
      await gateway.handleAcceptCall(phone1, { callerId: '+caller' });

      await gateway.handleAcceptCall(phone2, { callerId: '+caller' });

      expect(phone2.emit).toHaveBeenCalledWith('callEnded', {
        reason: 'answered_elsewhere',
      });

      expect(phone2.emit).not.toHaveBeenCalledWith(
        'callAccepted',
        expect.anything(),
      );
      expect(gateway['callSockets'].get('receiver')).toBe('s-phone1');
    });

    it('answering a call the caller already canceled ends it on that device', async () => {
      await ring();
      gateway.handleEndCall(caller);

      await gateway.handleAcceptCall(phone1, { callerId: '+caller' });

      expect(phone1.emit).toHaveBeenCalledWith('callEnded', {
        reason: 'caller_canceled',
      });
      expect(gateway['activeCalls'].size).toBe(0);
    });

    it('declining on one device tells the calling socket and stops the other devices', async () => {
      await ring();
      server.to.mockClear();
      server.except.mockClear();
      server.emit.mockClear();

      await gateway.handleRejectCall(phone2, { callerId: '+caller' });

      expect(server.to).toHaveBeenCalledWith('s-caller');
      expect(server.emit).toHaveBeenCalledWith('callRejected', {
        receiverId: 'receiver',
      });
      expect(server.except).toHaveBeenCalledWith('s-phone2');
      expect(server.emit).toHaveBeenCalledWith('callEnded', {
        callId: expect.any(String),
        reason: 'declined_elsewhere',
      });
      expect(gateway['pendingCalls'].size).toBe(0);
    });

    it('the caller closing another device does not cancel the ringing call', async () => {
      const callerPhone2 = makeSocket('s-caller-2', 'caller');
      await gateway.handleConnection(callerPhone2);
      await ring();

      await gateway.handleDisconnect(callerPhone2);

      expect(gateway['pendingCalls'].get('caller')).toMatchObject({
        targetId: 'receiver',
        callerSocketId: 's-caller',
      });
    });

    it('a repeated answer does not touch a newer call of the caller', async () => {
      await ring();
      await gateway.handleAcceptCall(phone1, { callerId: '+caller' });
      const other = { targetId: 'other', callerSocketId: 's-caller-2' };
      gateway['pendingCalls'].set('caller', other as never);

      await gateway.handleAcceptCall(phone1, { callerId: '+caller' });

      expect(gateway['pendingCalls'].get('caller')).toBe(other);
      expect(server.to).not.toHaveBeenCalledWith('s-caller-2');
    });

    describe('when no app of the callee is open', () => {
      beforeEach(async () => {
        await gateway.handleDisconnect(phone1);
        await gateway.handleDisconnect(phone2);
        server.to.mockClear();
        server.emit.mockClear();
      });

      it('and no phone of theirs rings, the caller hears target_offline', async () => {
        await ring();

        expect(caller.emit).toHaveBeenCalledWith('callError', {
          reason: 'target_offline',
        });
        expect(callPush.ring).not.toHaveBeenCalled();
        expect(gateway['pendingCalls'].size).toBe(0);
      });

      it('a push rings the phone', async () => {
        callPush.canRing.mockResolvedValue(true);
        callPush.ring.mockResolvedValue(true);
        await ring();

        expect(callPush.ring).toHaveBeenCalledTimes(1);
        expect(caller.emit).not.toHaveBeenCalledWith(
          'callError',
          expect.anything(),
        );
        expect(gateway['pendingCalls'].size).toBe(1);
      });

      it('a push that reaches no phone ends the call at once', async () => {
        callPush.canRing.mockResolvedValue(true);
        await ring();

        expect(caller.emit).toHaveBeenCalledWith('callError', {
          reason: 'target_offline',
        });
        expect(gateway['pendingCalls'].size).toBe(0);
      });
    });

    it('stops the closed apps only after the call push is out', async () => {
      let sent: (reached: boolean) => void = () => undefined;
      callPush.ring.mockReturnValue(
        new Promise<boolean>((resolve) => (sent = resolve)),
      );
      await ring();
      gateway.handleEndCall(caller);
      await new Promise(setImmediate);
      expect(callPush.stopRinging).not.toHaveBeenCalled();

      sent(true);
      await new Promise(setImmediate);
      expect(callPush.stopRinging).toHaveBeenCalledWith(
        'receiver',
        invite().callId,
        'caller_canceled',
      );
    });

    it('nobody rings when the caller hangs up before the call is placed', async () => {
      let found: (user: unknown) => void = () => undefined;
      usersMock.lookUpPhoneNumber.mockReturnValue(
        new Promise((resolve) => (found = resolve)),
      );
      const placing = ring();
      await new Promise(setImmediate);
      gateway.handleEndCall(caller);
      found({ _id: { toString: () => 'receiver' } });
      await placing;

      expect(invite()).toBeUndefined();
      expect(callPush.ring).not.toHaveBeenCalled();
      expect(gateway['pendingCalls'].size).toBe(0);
    });

    it('the caller hears when the server could not place the call', async () => {
      usersMock.findById.mockRejectedValue(new Error('database down'));
      await ring();
      expect(caller.emit).toHaveBeenCalledWith('callError', {
        reason: 'call_failed',
      });
    });
  });

  describe('group calls and closed apps', () => {
    const member = (id: string) => ({ toString: () => id });
    const start = () =>
      gateway.handleRequestGroupCall(mockSocket, {
        chatRoomId: 'g1',
        isVideo: false,
      });

    beforeEach(() => {
      configGet.mockReturnValue('test-secret-test-secret-test-secret');
      usersMock.findById.mockResolvedValue({
        name: 'Anna',
        phoneNumber: '+123',
      });
      findRoomById.mockResolvedValue({
        name: 'Family',
        participants: ['user-123', 'open', 'closed'].map(member),
      });
      gateway['hasForegroundSocket'] = jest.fn((id: string) =>
        Promise.resolve(id === 'open'),
      );
    });

    it('members without an open app get a notification that opens the chat', async () => {
      await start();
      await new Promise(setImmediate);

      expect(sendToUser).toHaveBeenCalledTimes(1);
      const [userId, message, options] = sendToUser.mock.calls[0];
      expect(userId).toBe('closed');
      expect(message.data).toEqual({ roomId: 'g1', chatRoomId: 'g1' });
      expect(message.render('en')).toEqual({
        title: 'Family',
        body: 'Group call from Anna',
      });
      expect(message.render('ar').body).toBe('مكالمة جماعية من Anna');
      expect(options).toEqual({ audience: 'phone', category: 'calls' });
    });

    it('once for each call', async () => {
      await start();
      await start();
      await new Promise(setImmediate);
      expect(sendToUser).toHaveBeenCalledTimes(1);
    });
  });

  describe('appState and push for backgrounded users', () => {
    const message = { _id: 'm1', createdAt: new Date(), content: 'Hi' };

    beforeEach(() => {
      (chatService.saveMessage as jest.Mock).mockResolvedValue({
        message,
        isNew: true,
      });
      findRoomById.mockResolvedValue({
        participants: [
          { toString: () => 'user-123' },
          { toString: () => 'peer' },
        ],
      });
      mockSocket.broadcast = {
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      };
    });

    const payload = {
      chatRoomId: 'room-456',
      content: 'Hi',
      clientMessageId: 'c1',
    };

    it('records the reported state on the socket', () => {
      const socket = { ...mockSocket, data: { ...mockSocket.data } };

      gateway.handleAppState(socket, { state: 'background' });
      expect(socket.data.background).toBe(true);

      gateway.handleAppState(socket, { state: 'foreground' });
      expect(socket.data.background).toBe(false);
    });

    it('pushes to a recipient whose sockets are all in the background', async () => {
      fetchSockets.mockResolvedValue([{ data: { background: true } }]);

      await gateway.handleSendMessage(mockSocket, payload);

      expect(server.in).toHaveBeenCalledWith('user:peer');
      expect(notifyOfflineUser).toHaveBeenCalledTimes(1);
      expect(notifyOfflineUser).toHaveBeenCalledWith(
        'peer',
        expect.objectContaining({ roomId: 'room-456', clientMessageId: 'c1' }),
      );
    });

    it('pushes to a recipient with no socket at all', async () => {
      fetchSockets.mockResolvedValue([]);

      await gateway.handleSendMessage(mockSocket, payload);

      expect(notifyOfflineUser).toHaveBeenCalledWith('peer', expect.anything());
    });

    it('does not push while one of the recipient sockets is in the foreground', async () => {
      fetchSockets.mockResolvedValue([
        { data: { background: true } },
        { data: {} },
      ]);

      await gateway.handleSendMessage(mockSocket, payload);

      expect(notifyOfflineUser).not.toHaveBeenCalled();
    });

    it("titles the push with the sender's name, or their phone without one", async () => {
      fetchSockets.mockResolvedValue([]);
      (chatService.saveMessage as jest.Mock).mockResolvedValue({
        message: { ...message, senderId: { _id: 'user-123', name: 'Alice' } },
        isNew: true,
      });

      await gateway.handleSendMessage(mockSocket, payload);
      expect(notifyOfflineUser).toHaveBeenCalledWith(
        'peer',
        expect.objectContaining({ senderName: 'Alice' }),
      );

      notifyOfflineUser.mockClear();
      (chatService.saveMessage as jest.Mock).mockResolvedValue({
        message: { ...message, senderId: { _id: 'user-123', name: '' } },
        isNew: true,
      });
      await gateway.handleSendMessage(mockSocket, payload);
      expect(notifyOfflineUser).toHaveBeenCalledWith(
        'peer',
        expect.objectContaining({ senderName: '+123' }),
      );
    });

    it('never pushes to the sender', async () => {
      fetchSockets.mockResolvedValue([]);

      await gateway.handleSendMessage(mockSocket, payload);

      expect(notifyOfflineUser).not.toHaveBeenCalledWith(
        'user-123',
        expect.anything(),
      );
    });
  });

  describe('receipts reach the room, not the reader’s own devices', () => {
    beforeEach(() => {
      server.to.mockClear();
      server.except.mockClear();
      server.emit.mockClear();
    });

    it('messageDelivered', async () => {
      chatService.markMessagesDelivered = jest
        .fn()
        .mockResolvedValue(undefined);

      await gateway.handleMarkDelivered(mockSocket, {
        chatRoomId: 'room-1',
        clientMessageId: 'c1',
      });

      expect(server.to).toHaveBeenCalledWith('room-1');
      expect(server.except).toHaveBeenCalledWith('user:user-123');
      expect(server.emit).toHaveBeenCalledWith('messageDelivered', {
        chatRoomId: 'room-1',
        clientMessageIds: ['c1'],
        deliveredTo: 'user-123',
      });
    });

    it('messageRead', async () => {
      chatService.markMessagesRead = jest.fn().mockResolvedValue({});

      await gateway.handleMarkRead(mockSocket, {
        chatRoomId: 'room-1',
        clientMessageIds: ['c1'],
      });

      expect(server.to).toHaveBeenCalledWith('room-1');
      expect(server.except).toHaveBeenCalledWith('user:user-123');
      expect(server.emit).toHaveBeenCalledWith('messageRead', {
        chatRoomId: 'room-1',
        clientMessageIds: ['c1'],
        readBy: 'user-123',
      });
    });
  });

  describe('handleJoinRoom', () => {
    it('should join the room', async () => {
      const result = await gateway.handleJoinRoom(mockSocket, 'room-456');
      expect(mockSocket.join).toHaveBeenCalledWith('room-456');
      expect(result).toEqual({ event: 'joinedRoom', data: 'room-456' });
    });

    it('does not join a room the user is not in', async () => {
      isRoomMember.mockResolvedValue(false);
      mockSocket.join.mockClear();

      const result = await gateway.handleJoinRoom(mockSocket, 'user:other');

      expect(isRoomMember).toHaveBeenCalledWith('user-123', 'user:other');
      expect(mockSocket.join).not.toHaveBeenCalled();
      expect(result).toEqual({ event: 'joinRoomDenied', data: 'user:other' });
    });
  });

  describe('events that name a room (S5)', () => {
    const toOthers = jest.fn();

    beforeEach(() => {
      toOthers.mockReset();
      mockSocket.emit.mockClear();
      mockSocket.to.mockReset().mockReturnValue({ emit: toOthers });
      mockSocket.rooms = new Set(['test-socket-id', 'room-1']);
      mockSocket.broadcast = { to: () => ({ emit: toOthers }) };
      server.to.mockClear();
      server.emit.mockClear();
      configGet.mockReturnValue('a-value-of-at-least-32-characters');
    });

    afterEach(() => {
      delete mockSocket.rooms;
      delete mockSocket.broadcast;
      mockSocket.to.mockReset().mockReturnThis();
    });

    it('typing reaches only a room the socket is in', () => {
      gateway.handleTyping(mockSocket, { roomId: 'room-2', isTyping: true });
      gateway.handleTyping(mockSocket, undefined as never);
      expect(toOthers).not.toHaveBeenCalled();

      gateway.handleTyping(mockSocket, { roomId: 'room-1', isTyping: true });
      expect(mockSocket.to).toHaveBeenCalledWith('room-1');
      expect(toOthers).toHaveBeenCalledWith(
        'userTyping',
        expect.objectContaining({ userId: 'user-123' }),
      );
    });

    it('a stranger cannot start or enter a group call', async () => {
      isRoomMember.mockResolvedValue(false);

      await gateway.handleRequestGroupCall(mockSocket, {
        chatRoomId: 'room-1',
        isVideo: false,
      });
      await gateway.handleAcceptGroupCall(mockSocket, { chatRoomId: 'room-1' });

      expect(mockSocket.emit.mock.calls).toEqual([
        ['callError', { reason: 'not_a_participant' }],
        ['callError', { reason: 'not_a_participant' }],
      ]);
    });

    it('only someone in the call can say that they record it', async () => {
      findRoomById.mockResolvedValue({ participants: ['user-123', 'user-9'] });
      await gateway.handleRequestGroupCall(mockSocket, {
        chatRoomId: 'room-1',
        isVideo: false,
      });
      server.emit.mockClear();
      const payload = { chatRoomId: 'room-1', isRecording: true };

      gateway.handleGroupCallRecordingStateChanged(
        { ...mockSocket, user: { userId: 'user-9', phoneNumber: '+9' } },
        payload,
      );
      expect(server.emit).not.toHaveBeenCalled();

      gateway.handleGroupCallRecordingStateChanged(mockSocket, payload);
      expect(server.emit).toHaveBeenCalledWith(
        'groupCallRecordingStateChanged',
        expect.objectContaining({ recorderId: 'user-123' }),
      );
    });

    it('screen sharing needs membership and names the real sharer', async () => {
      const redisSet = jest.fn().mockResolvedValue('OK');
      (gateway as unknown as { redis: unknown }).redis = { set: redisSet };
      const payload = {
        chatRoomId: 'room-1',
        userId: 'someone-else',
        userName: 'Me',
        isSharing: true,
        withAudio: false,
      };

      isRoomMember.mockResolvedValue(false);
      await gateway.handleScreenShareStateChanged(mockSocket, payload);
      expect(redisSet).not.toHaveBeenCalled();
      expect(toOthers).not.toHaveBeenCalled();

      isRoomMember.mockResolvedValue(true);
      await gateway.handleScreenShareStateChanged(mockSocket, payload);
      expect(toOthers).toHaveBeenCalledWith(
        'screenShareStateChanged',
        expect.objectContaining({ userId: 'user-123' }),
      );
    });
  });

  it('removeFromRoom takes every socket of the user out of the room', async () => {
    await gateway.removeFromRoom('user-9', 'room-1');

    expect(server.in).toHaveBeenCalledWith('user:user-9');
    expect(socketsLeave).toHaveBeenCalledWith('room-1');
  });

  describe('handleSendMessage', () => {
    it('emits messageSent to the sender and broadcasts newMessage to the room', async () => {
      const message = {
        _id: 'msg-123',
        createdAt: new Date(),
        content: 'Hello',
      };
      (chatService.saveMessage as jest.Mock).mockResolvedValue({
        message,
        isNew: true,
      });
      const broadcastEmit = jest.fn();
      mockSocket.broadcast = {
        to: jest.fn().mockReturnValue({ emit: broadcastEmit }),
      };
      const payload = {
        chatRoomId: 'room-456',
        content: 'Hello',
        clientMessageId: 'c1',
      };

      await gateway.handleSendMessage(mockSocket, payload);

      expect(chatService.saveMessage).toHaveBeenCalledWith('user-123', payload);
      expect(mockSocket.emit).toHaveBeenCalledWith('messageSent', {
        clientMessageId: 'c1',
        createdAt: message.createdAt,
      });
      expect(mockSocket.broadcast.to).toHaveBeenCalledWith('room-456');
      expect(broadcastEmit).toHaveBeenCalledWith('newMessage', message);
    });

    it('never writes the text of a message to the logs', async () => {
      const levels = ['log', 'debug', 'verbose', 'warn', 'error'] as const;
      const logs = levels.map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(),
      );
      (chatService.saveMessage as jest.Mock).mockResolvedValue({
        message: { createdAt: new Date(), content: 'our secret' },
        isNew: false,
      });

      await gateway.handleSendMessage(mockSocket, {
        chatRoomId: 'room-456',
        content: 'our secret',
        clientMessageId: 'c1',
      });

      const lines = JSON.stringify(logs.flatMap((log) => log.mock.calls));
      logs.forEach((log) => log.mockRestore());
      expect(lines).toContain('c1');
      expect(lines).not.toContain('our secret');
    });
  });

  describe('handleDeleteForEveryone', () => {
    beforeEach(() => {
      deleteForEveryone.mockReset();
      mockServer.to.mockClear();
      mockServer.emit.mockClear();
      mockSocket.emit.mockClear();
    });

    it('broadcasts messageDeleted to the room stored on the message, not the payload', async () => {
      deleteForEveryone.mockResolvedValue({ chatRoomId: 'room-db' });

      await gateway.handleDeleteForEveryone(mockSocket, {
        clientMessageId: 'c1',
      });

      expect(deleteForEveryone).toHaveBeenCalledWith('user-123', 'c1');
      expect(mockServer.to).toHaveBeenCalledWith('room-db');
      expect(mockServer.emit).toHaveBeenCalledWith('messageDeleted', {
        clientMessageId: 'c1',
        chatRoomId: 'room-db',
      });
    });

    it('ignores a chatRoomId sent by the client', async () => {
      deleteForEveryone.mockResolvedValue({ chatRoomId: 'room-db' });

      await gateway.handleDeleteForEveryone(mockSocket, {
        clientMessageId: 'c1',
        chatRoomId: 'room-other',
      });

      expect(mockServer.to).toHaveBeenCalledWith('room-db');
      expect(mockServer.to).not.toHaveBeenCalledWith('room-other');
    });

    it('emits messageDeleteFailed to the sender when the delete is not allowed', async () => {
      deleteForEveryone.mockResolvedValue(null);

      await gateway.handleDeleteForEveryone(mockSocket, {
        clientMessageId: 'c1',
      });

      expect(mockServer.emit).not.toHaveBeenCalled();
      expect(mockSocket.emit).toHaveBeenCalledWith('messageDeleteFailed', {
        clientMessageId: 'c1',
        reason: 'not_allowed',
      });
    });

    it('emits messageDeleteFailed when the delete throws', async () => {
      deleteForEveryone.mockRejectedValue(new Error('db down'));

      await gateway.handleDeleteForEveryone(mockSocket, {
        clientMessageId: 'c1',
      });

      expect(mockSocket.emit).toHaveBeenCalledWith('messageDeleteFailed', {
        clientMessageId: 'c1',
        reason: 'server_error',
      });
    });
  });

  describe('handleUploadStatus (T022)', () => {
    it('emits statusUploaded with the server id and clientStatusId on success', async () => {
      const createdAt = new Date('2026-06-10T00:00:00.000Z');
      (statusService.createStatus as jest.Mock).mockResolvedValue({
        status: { clientStatusId: 'client-1', id: 'server-1', createdAt },
        isNew: true,
      });
      const payload = {
        clientStatusId: 'client-1',
        contentType: 'text',
        textContent: 'hello',
      } as any;

      await gateway.handleUploadStatus(mockSocket, payload);

      expect(statusService.createStatus).toHaveBeenCalledWith(
        'user-123',
        payload,
      );
      expect(mockSocket.emit).toHaveBeenCalledWith('statusUploaded', {
        clientStatusId: 'client-1',
        id: 'server-1',
        createdAt,
      });
    });

    it('emits an error event when createStatus throws', async () => {
      (statusService.createStatus as jest.Mock).mockRejectedValue(
        new Error('audience must be a subset of mutual contacts'),
      );
      const payload = { clientStatusId: 'client-2' } as any;

      await gateway.handleUploadStatus(mockSocket, payload);

      expect(mockSocket.emit).toHaveBeenCalledWith('error', {
        message: 'audience must be a subset of mutual contacts',
      });
    });
  });

  describe('handleStatusViewed (T037)', () => {
    it('records the view for the authenticated user', async () => {
      await gateway.handleStatusViewed(mockSocket, 'status-1');
      expect(statusService.recordView).toHaveBeenCalledWith(
        'status-1',
        'user-123',
      );
    });

    it('does nothing when statusId is missing', async () => {
      await gateway.handleStatusViewed(mockSocket, '');
      expect(statusService.recordView).not.toHaveBeenCalled();
    });

    it('swallows errors from recordView', async () => {
      (statusService.recordView as jest.Mock).mockRejectedValue(
        new Error('boom'),
      );
      await expect(
        gateway.handleStatusViewed(mockSocket, 'status-1'),
      ).resolves.toBeUndefined();
    });
  });

  describe('handleShareLocation (018-snap-map-realtime, FR-006/006a)', () => {
    let usersServiceInstance: any;
    let moduleRef: TestingModule;

    beforeEach(async () => {
      moduleRef = await Test.createTestingModule({
        providers: [
          ChatGateway,
          { provide: JwtService, useValue: jwtService },
          { provide: ChatService, useValue: chatService },
          {
            provide: UsersService,
            useValue: {
              updateOnlineStatus: jest.fn().mockResolvedValue(undefined),
              updateLocation: jest
                .fn()
                .mockResolvedValue(new Date('2026-06-21T00:00:00.000Z')),
              isGhostMode: jest.fn().mockResolvedValue(false),
              findLocationPeerIds: jest
                .fn()
                .mockResolvedValue(['peer-1', 'peer-2']),
            },
          },
          { provide: ConfigService, useValue: { get: jest.fn() } },
          {
            provide: PushService,
            useValue: {
              notifyOfflineUser: jest.fn().mockResolvedValue(undefined),
            },
          },
          { provide: CallPushService, useValue: callPush },
          {
            provide: ChatRoomsRepository,
            useValue: { findById: jest.fn(), findOne: jest.fn() },
          },
          {
            provide: 'REDIS_CLIENT',
            useValue: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
          },
          { provide: StatusService, useValue: statusService },
          { provide: LocationBatchService, useValue: locationBatchService },
          { provide: PresenceService, useValue: presence },
          { provide: AuthSessionsRepository, useValue: authSessions },
          { provide: WsSessionsService, useValue: wsSessions },
        ],
      }).compile();

      gateway = moduleRef.get<ChatGateway>(ChatGateway);
      gateway.server = mockServer;
      usersServiceInstance = moduleRef.get<UsersService>(UsersService);

      (chatService.getUserRoomsForSocket as jest.Mock).mockResolvedValue([
        { _id: 'room-1' },
      ]);
      await gateway.handleConnection(mockSocket);
    });

    it('persists immediately and enqueues into the batch for every location peer', async () => {
      await gateway.handleShareLocation(mockSocket, {
        longitude: 31.22,
        latitude: 30.05,
      });

      expect(usersServiceInstance.updateLocation).toHaveBeenCalledWith(
        'user-123',
        31.22,
        30.05,
      );
      expect(locationBatchService.enqueue).toHaveBeenCalledTimes(2);
      expect(locationBatchService.enqueue).toHaveBeenCalledWith(
        'peer-1',
        'user-123',
        expect.objectContaining({
          userId: 'user-123',
          longitude: 31.22,
          latitude: 30.05,
        }),
      );
    });

    it('persists but does NOT enqueue when the user is in Ghost Mode (FR-011)', async () => {
      (usersServiceInstance.isGhostMode as jest.Mock).mockResolvedValue(true);

      await gateway.handleShareLocation(mockSocket, {
        longitude: 31.22,
        latitude: 30.05,
      });

      expect(usersServiceInstance.updateLocation).toHaveBeenCalled();
      expect(locationBatchService.enqueue).not.toHaveBeenCalled();
    });

    it('ignores malformed payloads', async () => {
      await gateway.handleShareLocation(mockSocket, {
        longitude: NaN,
        latitude: 30.05,
      });
      expect(usersServiceInstance.updateLocation).not.toHaveBeenCalled();
    });
  });

  describe('handleStopSharingLocation (018-snap-map-realtime)', () => {
    let usersServiceInstance: any;
    let moduleRef: TestingModule;

    beforeEach(async () => {
      moduleRef = await Test.createTestingModule({
        providers: [
          ChatGateway,
          { provide: JwtService, useValue: jwtService },
          { provide: ChatService, useValue: chatService },
          {
            provide: UsersService,
            useValue: {
              updateOnlineStatus: jest.fn().mockResolvedValue(undefined),
              setSharingLocation: jest.fn().mockResolvedValue(undefined),
              findLocationPeerIds: jest
                .fn()
                .mockResolvedValue(['peer-1', 'peer-2']),
            },
          },
          { provide: ConfigService, useValue: { get: jest.fn() } },
          {
            provide: PushService,
            useValue: {
              notifyOfflineUser: jest.fn().mockResolvedValue(undefined),
            },
          },
          { provide: CallPushService, useValue: callPush },
          {
            provide: ChatRoomsRepository,
            useValue: { findById: jest.fn(), findOne: jest.fn() },
          },
          {
            provide: 'REDIS_CLIENT',
            useValue: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
          },
          { provide: StatusService, useValue: statusService },
          { provide: LocationBatchService, useValue: locationBatchService },
          { provide: PresenceService, useValue: presence },
          { provide: AuthSessionsRepository, useValue: authSessions },
          { provide: WsSessionsService, useValue: wsSessions },
        ],
      }).compile();

      gateway = moduleRef.get<ChatGateway>(ChatGateway);
      gateway.server = mockServer;
      usersServiceInstance = moduleRef.get<UsersService>(UsersService);

      (chatService.getUserRoomsForSocket as jest.Mock).mockResolvedValue([
        { _id: 'room-1' },
      ]);
      await gateway.handleConnection(mockSocket);
      mockServer.to.mockClear();
      mockServer.emit.mockClear();
    });

    it('persists the stopped state and sends locationHidden to every location peer', async () => {
      await gateway.handleStopSharingLocation(mockSocket);

      expect(usersServiceInstance.setSharingLocation).toHaveBeenCalledWith(
        'user-123',
        false,
      );
      expect(mockServer.to.mock.calls).toEqual([
        ['user:peer-1'],
        ['user:peer-2'],
      ]);
      expect(mockServer.emit).toHaveBeenCalledWith('locationHidden', {
        userId: 'user-123',
      });
    });

    it('cancels any not-yet-flushed batch entry so it cannot resurrect the marker', async () => {
      await gateway.handleStopSharingLocation(mockSocket);

      expect(locationBatchService.cancel).toHaveBeenCalledWith('user-123');
    });
  });
});
