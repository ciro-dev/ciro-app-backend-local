import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import type { Server } from 'socket.io';
import { TranslationGateway, AuthenticatedSocket } from './translation.gateway';
import { ChatRoomsRepository } from '../chat/chat-rooms.repository';
import { TranslationManagerService } from './services/translation-manager.service';
import { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import { WsSessionsService } from '../../common/ws/ws-sessions.service';

describe('TranslationGateway', () => {
  let gateway: TranslationGateway;
  let jwtService: jest.Mocked<Partial<JwtService>>;
  let chatRoomsRepository: jest.Mocked<Partial<ChatRoomsRepository>>;
  let translationManagerService: jest.Mocked<
    Partial<TranslationManagerService>
  >;

  const mockSocket = {
    id: 'test-socket-id',
    user: { userId: 'listener-1', phoneNumber: '+123' },
    emit: jest.fn(),
  } as unknown as AuthenticatedSocket;

  const mockServer = {
    to: jest.fn().mockReturnThis(),
    emit: jest.fn(),
  };

  beforeEach(async () => {
    jwtService = { verifyAsync: jest.fn() };
    chatRoomsRepository = { findOne: jest.fn() };
    translationManagerService = {
      setEventHandler: jest.fn(),
      subscribe: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TranslationGateway,
        { provide: JwtService, useValue: jwtService },
        { provide: ChatRoomsRepository, useValue: chatRoomsRepository },
        {
          provide: TranslationManagerService,
          useValue: translationManagerService,
        },
        {
          provide: AuthSessionsRepository,
          useValue: { isActive: jest.fn().mockResolvedValue(true) },
        },
        {
          provide: WsSessionsService,
          useValue: { attach: jest.fn(), disconnectSession: jest.fn() },
        },
      ],
    }).compile();

    gateway = module.get(TranslationGateway);
    gateway.server = mockServer as unknown as Server;
    mockSocket.emit = jest.fn();
  });

  it('registers itself as the manager event handler on construction', () => {
    expect(translationManagerService.setEventHandler).toHaveBeenCalledWith(
      gateway,
    );
  });

  describe('afterInit', () => {
    it('installs the handshake auth middleware on the server', () => {
      const use = jest.fn();
      gateway.afterInit({ use } as unknown as Server);
      expect(use).toHaveBeenCalledTimes(1);
    });
  });

  describe('handleConnection', () => {
    it('takes the user the handshake middleware attached and joins the personal room', async () => {
      const socket = {
        id: 'sock-3',
        data: { user: { userId: 'listener-1', phoneNumber: '+123' } },
        join: jest.fn(),
        disconnect: jest.fn(),
      } as unknown as AuthenticatedSocket;

      await gateway.handleConnection(socket);

      expect(socket.user).toEqual({
        userId: 'listener-1',
        phoneNumber: '+123',
      });

      expect(socket.join).toHaveBeenCalledWith('user:listener-1');
      expect(jwtService.verifyAsync).not.toHaveBeenCalled();
    });

    it('disconnects a socket that has no authenticated user', async () => {
      const socket = {
        id: 'sock-4',
        data: {},
        join: jest.fn(),
        disconnect: jest.fn(),
      } as unknown as AuthenticatedSocket;

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);

      expect(socket.join).not.toHaveBeenCalled();
    });
  });

  describe('assertRoomMember via handleSubscribe (call rooms)', () => {
    const caller = '6b2937560cb8b870a43d0984';
    const receiver = '6b1ec3af7ab2730241797ef3';
    const callRoomId = `call_${caller}_${receiver}`;

    it('lets a party of a 1-to-1 call room subscribe without a ChatRoom lookup', async () => {
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'subscribed',
        targetLanguage: 'es',
        remainingSeconds: 90,
      });
      const socket = {
        id: 'sock-5',
        user: { userId: receiver, phoneNumber: '+1' },
        emit: jest.fn(),
      } as unknown as AuthenticatedSocket;

      await gateway.handleSubscribe(socket, {
        roomId: callRoomId,
        speakerId: caller,
        targetLanguage: 'es',
      });

      expect(chatRoomsRepository.findOne).not.toHaveBeenCalled();
      expect(translationManagerService.subscribe).toHaveBeenCalled();
    });

    it('denies a user who is not one of the two ids in the call room name', async () => {
      const socket = {
        id: 'sock-6',
        user: { userId: '6b0000000000000000000001', phoneNumber: '+1' },
        emit: jest.fn(),
      } as unknown as AuthenticatedSocket;

      await gateway.handleSubscribe(socket, {
        roomId: callRoomId,
        speakerId: caller,
        targetLanguage: 'es',
      });

      expect(socket.emit).toHaveBeenCalledWith('translation:denied', {
        roomId: callRoomId,
        speakerId: caller,
        reason: 'not_a_participant',
      });
      expect(translationManagerService.subscribe).not.toHaveBeenCalled();
    });
  });

  describe('handleSubscribe', () => {
    // A ChatRoom ObjectId: ids that are neither this nor a call room are denied.
    const payload = {
      roomId: '6b29375600000000000000aa',
      speakerId: 'speaker-1',
      targetLanguage: 'es',
    };

    it('denies an unauthenticated socket without calling the manager (FR-019)', async () => {
      const unauthenticatedSocket = {
        id: 'sock-2',
        emit: jest.fn(),
      } as unknown as AuthenticatedSocket;

      await gateway.handleSubscribe(unauthenticatedSocket, payload);

      expect(unauthenticatedSocket.emit).toHaveBeenCalledWith(
        'translation:denied',
        {
          roomId: payload.roomId,
          speakerId: payload.speakerId,
          reason: 'unauthenticated',
        },
      );
      expect(translationManagerService.subscribe).not.toHaveBeenCalled();
    });

    it('denies a socket whose user is not a participant of the room (FR-019)', async () => {
      (chatRoomsRepository.findOne as jest.Mock).mockResolvedValue(null);

      await gateway.handleSubscribe(mockSocket, payload);

      expect(chatRoomsRepository.findOne).toHaveBeenCalledWith({
        _id: payload.roomId,
        participants: 'listener-1',
      });

      expect(mockSocket.emit).toHaveBeenCalledWith('translation:denied', {
        roomId: payload.roomId,
        speakerId: payload.speakerId,
        reason: 'not_a_participant',
      });
      expect(translationManagerService.subscribe).not.toHaveBeenCalled();
    });

    it('emits translation:subscribed with the manager result for an authorized member', async () => {
      (chatRoomsRepository.findOne as jest.Mock).mockResolvedValue({
        _id: payload.roomId,
      });
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'subscribed',
        targetLanguage: 'es',
        remainingSeconds: 90,
      });

      await gateway.handleSubscribe(mockSocket, payload);

      expect(translationManagerService.subscribe).toHaveBeenCalledWith(
        payload.roomId,
        'speaker-1',
        'listener-1',
        'es',
        'captions',
      );

      expect(mockSocket.emit).toHaveBeenCalledWith('translation:subscribed', {
        roomId: payload.roomId,
        speakerId: payload.speakerId,
        targetLanguage: 'es',
        remainingSeconds: 90,
        mode: 'captions',
      });
    });

    it('emits translation:denied with the reason returned by the manager', async () => {
      (chatRoomsRepository.findOne as jest.Mock).mockResolvedValue({
        _id: payload.roomId,
      });
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'denied',
        reason: 'insufficient_credits',
      });

      await gateway.handleSubscribe(mockSocket, payload);

      expect(mockSocket.emit).toHaveBeenCalledWith('translation:denied', {
        roomId: payload.roomId,
        speakerId: payload.speakerId,
        reason: 'insufficient_credits',
      });
    });

    it('emits translation_unavailable when the manager cannot open the pipeline', async () => {
      (chatRoomsRepository.findOne as jest.Mock).mockResolvedValue({
        _id: payload.roomId,
      });
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'unavailable',
        reason: 'service_outage',
        transient: true,
      });

      await gateway.handleSubscribe(mockSocket, payload);

      expect(mockSocket.emit).toHaveBeenCalledWith('translation_unavailable', {
        roomId: payload.roomId,
        speakerId: payload.speakerId,
        reason: 'service_outage',
        transient: true,
      });
    });
  });

  describe('modes and reconnects', () => {
    const roomId = '6b29375600000000000000aa';
    const payload = { roomId, speakerId: 'speaker-1', targetLanguage: 'es' };
    const socket = (id: string) =>
      ({
        id,
        user: { userId: 'listener-1', phoneNumber: '+1' },
        emit: jest.fn(),
      }) as unknown as AuthenticatedSocket;
    let unsubscribe: jest.Mock;

    beforeEach(() => {
      (chatRoomsRepository.findOne as jest.Mock).mockResolvedValue({});
      unsubscribe = jest.fn().mockResolvedValue(undefined);
      translationManagerService.unsubscribe = unsubscribe;
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'subscribed',
        targetLanguage: 'es',
        remainingSeconds: 90,
        voiceIdentity: 'translation-voice:speaker-1:es',
        model: 'google-plus',
      });
    });

    it.each(['handleSubscribe', 'handleChangeLanguage'] as const)(
      'passes voice mode on and returns its fields: %s',
      async (handler) => {
        const client = socket('s1');
        await gateway[handler](client, { ...payload, mode: 'voice' });
        expect(translationManagerService.subscribe).toHaveBeenCalledWith(
          roomId,
          'speaker-1',
          'listener-1',
          'es',
          'voice',
        );
        expect(client.emit).toHaveBeenCalledWith('translation:subscribed', {
          roomId,
          speakerId: 'speaker-1',
          targetLanguage: 'es',
          remainingSeconds: 90,
          mode: 'voice',
          voiceIdentity: 'translation-voice:speaker-1:es',
          model: 'google-plus',
        });
      },
    );

    it('says nothing about a request that a newer one replaced', async () => {
      (translationManagerService.subscribe as jest.Mock).mockResolvedValue({
        status: 'superseded',
      });
      const client = socket('s1');
      await gateway.handleSubscribe(client, payload);
      expect(client.emit).not.toHaveBeenCalled();
    });

    it('ends the subscription when its socket disconnects', async () => {
      const client = socket('s1');
      await gateway.handleSubscribe(client, payload);
      await gateway.handleDisconnect(client);
      expect(unsubscribe).toHaveBeenCalledWith(
        roomId,
        'speaker-1',
        'listener-1',
        'left_call',
      );
    });

    it('keeps the new socket subscribed when the old one disconnects late', async () => {
      const old = socket('s1');
      const current = socket('s2');
      await gateway.handleSubscribe(old, payload);
      await gateway.handleSubscribe(current, payload);
      await gateway.handleDisconnect(old);
      expect(unsubscribe).not.toHaveBeenCalled();
      await gateway.handleDisconnect(current);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('onTranslationUnavailable', () => {
    it('targets the affected listener via their personal room', () => {
      gateway.onTranslationUnavailable('listener-1', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        reason: 'language_undetected',
        transient: false,
      });

      expect(mockServer.to).toHaveBeenCalledWith('user:listener-1');
      expect(mockServer.emit).toHaveBeenCalledWith('translation_unavailable', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        reason: 'language_undetected',
        transient: false,
      });
    });
  });

  describe('onCreditsLow (FR-024a, SC-015)', () => {
    it('emits credits_low to the affected listener', () => {
      gateway.onCreditsLow('listener-1', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        remainingSeconds: 30,
        thresholdSeconds: 30,
      });

      expect(mockServer.to).toHaveBeenCalledWith('user:listener-1');
      expect(mockServer.emit).toHaveBeenCalledWith('credits_low', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        remainingSeconds: 30,
        thresholdSeconds: 30,
      });
    });
  });

  describe('onCreditsExhausted (FR-023, FR-024, SC-012)', () => {
    it('emits credits_exhausted to the affected listener', () => {
      gateway.onCreditsExhausted('listener-1', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        remainingSeconds: 0,
        action: 'branch_closed',
      });

      expect(mockServer.to).toHaveBeenCalledWith('user:listener-1');
      expect(mockServer.emit).toHaveBeenCalledWith('credits_exhausted', {
        roomId: 'room-1',
        speakerId: 'speaker-1',
        remainingSeconds: 0,
        action: 'branch_closed',
      });
    });
  });
});
