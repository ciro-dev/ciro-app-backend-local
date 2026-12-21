import { Test, TestingModule } from '@nestjs/testing';
import { ChatService } from './chat.service';
import { ChatRoomsRepository } from './chat-rooms.repository';
import { MessagesRepository } from './messages.repository';
import { UsersRepository } from '../users/users.repository';
import { Types } from 'mongoose';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

describe('ChatService', () => {
  let service: ChatService;
  let chatRoomsRepository: {
    findPrivateRoom: jest.Mock;
    create: jest.Mock;
    findById: jest.Mock;
    findOne: jest.Mock;
    updateLastMessage: jest.Mock;
    getUserRooms: jest.Mock;
    getUserRoomIds: jest.Mock;
  };
  let messagesRepository: {
    findByClientMessageId: jest.Mock;
    create: jest.Mock;
    markRead: jest.Mock;
    markDelivered: jest.Mock;
    findOne: jest.Mock;
    getRoomMessages: jest.Mock;
    fetchStatusesByClientIds: jest.Mock;
  };

  const mockRoom = {
    _id: new Types.ObjectId(),
    type: 'PRIVATE',
    participants: [new Types.ObjectId(), new Types.ObjectId()],
    save: jest.fn().mockResolvedValue({}),
  };

  const mockMessage = {
    _id: new Types.ObjectId(),
    chatRoomId: mockRoom._id,
    senderId: mockRoom.participants[0],
    content: 'Hello',
    save: jest.fn().mockResolvedValue({}),
    populate: jest.fn().mockResolvedValue({}),
  };

  beforeEach(async () => {
    chatRoomsRepository = {
      findPrivateRoom: jest.fn(),
      create: jest.fn().mockResolvedValue(mockRoom),
      findById: jest.fn(),
      findOne: jest.fn(),
      updateLastMessage: jest.fn(),
      getUserRooms: jest.fn(),
      getUserRoomIds: jest.fn().mockResolvedValue([]),
    };
    messagesRepository = {
      findByClientMessageId: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(mockMessage),
      markRead: jest.fn().mockResolvedValue(undefined),
      markDelivered: jest.fn().mockResolvedValue(undefined),
      findOne: jest.fn(),
      getRoomMessages: jest.fn().mockResolvedValue([]),
      fetchStatusesByClientIds: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChatService,
        { provide: ChatRoomsRepository, useValue: chatRoomsRepository },
        { provide: MessagesRepository, useValue: messagesRepository },
        { provide: UsersRepository, useValue: { findById: jest.fn() } },
      ],
    }).compile();

    service = module.get<ChatService>(ChatService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createPrivateRoom', () => {
    it('should return an existing room if it exists', async () => {
      chatRoomsRepository.findPrivateRoom.mockResolvedValue(mockRoom);
      const result = await service.createPrivateRoom(
        mockRoom.participants[0].toHexString(),
        mockRoom.participants[1].toHexString(),
      );
      expect(result).toEqual(mockRoom);
      expect(chatRoomsRepository.findPrivateRoom).toHaveBeenCalled();
    });

    it('should create a new room if it does not exist', async () => {
      chatRoomsRepository.findPrivateRoom.mockResolvedValue(null);
      const result = await service.createPrivateRoom(
        mockRoom.participants[0].toHexString(),
        mockRoom.participants[1].toHexString(),
      );
      expect(result).toBeDefined();
      expect(chatRoomsRepository.create).toHaveBeenCalled();
    });
  });

  describe('saveMessage', () => {
    it('should throw NotFoundException if room does not exist', async () => {
      chatRoomsRepository.findById.mockResolvedValue(null);
      await expect(
        service.saveMessage(mockRoom.participants[0].toHexString(), {
          chatRoomId: mockRoom._id.toHexString(),
          content: 'Hi',
          clientMessageId: 'client-msg-1',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should save a message and update room lastMessage', async () => {
      chatRoomsRepository.findById.mockResolvedValue(mockRoom);
      const result = await service.saveMessage(
        mockRoom.participants[0].toHexString(),
        {
          chatRoomId: mockRoom._id.toHexString(),
          content: 'Hi',
          clientMessageId: 'client-msg-2',
        },
      );
      expect(result).toBeDefined();
      expect(messagesRepository.create).toHaveBeenCalled();
      expect(chatRoomsRepository.updateLastMessage).toHaveBeenCalledWith(
        mockRoom._id.toHexString(),
        mockMessage._id.toString(),
      );
    });
  });

  describe('receipts', () => {
    const roomId = mockRoom._id.toHexString();
    const readerId = mockRoom.participants[1].toHexString();

    it('markMessagesDelivered passes the room to the repository', async () => {
      chatRoomsRepository.findOne.mockResolvedValue(mockRoom);

      await service.markMessagesDelivered(readerId, roomId, ['c1']);

      expect(messagesRepository.markDelivered).toHaveBeenCalledWith(
        roomId,
        ['c1'],
        readerId,
      );
    });

    it('markMessagesRead passes the room to the repository', async () => {
      chatRoomsRepository.findOne.mockResolvedValue(mockRoom);

      await service.markMessagesRead(readerId, roomId, ['c1']);

      expect(messagesRepository.markRead).toHaveBeenCalledWith(
        roomId,
        ['c1'],
        readerId,
      );
    });

    it('a group message needs every member but the sender to reach "read"', async () => {
      const group = {
        ...mockRoom,
        type: 'GROUP',
        participants: [
          new Types.ObjectId(),
          new Types.ObjectId(),
          new Types.ObjectId(),
          new Types.ObjectId(),
        ],
      };
      chatRoomsRepository.findOne.mockResolvedValue(group);
      messagesRepository.findOne.mockResolvedValue({ readBy: ['a'] });

      const counts = await service.markMessagesRead(readerId, roomId, ['c1']);

      expect(messagesRepository.markRead).toHaveBeenCalledWith(
        roomId,
        ['c1'],
        readerId,
        3,
      );
      expect(counts).toEqual({ readByCount: 1, participantCount: 3 });
    });

    it('rejects a user who is not in the room, without touching messages', async () => {
      chatRoomsRepository.findOne.mockResolvedValue(null);

      await expect(
        service.markMessagesRead(readerId, roomId, ['c1']),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.markMessagesDelivered(readerId, roomId, ['c1']),
      ).rejects.toThrow(ForbiddenException);
      expect(messagesRepository.markRead).not.toHaveBeenCalled();
      expect(messagesRepository.markDelivered).not.toHaveBeenCalled();
    });
  });

  describe('getUserRooms', () => {
    it('should query rooms for the given user', async () => {
      chatRoomsRepository.getUserRooms.mockResolvedValue([mockRoom]);

      const result = await service.getUserRooms(
        mockRoom.participants[0].toHexString(),
      );
      expect(result).toEqual([mockRoom]);
      expect(chatRoomsRepository.getUserRooms).toHaveBeenCalledWith(
        mockRoom.participants[0].toHexString(),
        20,
        undefined,
      );
    });
  });
  describe('room access (getRoomMessages, syncStatuses)', () => {
    const roomId = mockRoom._id.toHexString();
    const userId = mockRoom.participants[1].toHexString();

    it('returns messages to a member', async () => {
      chatRoomsRepository.findOne.mockResolvedValue(mockRoom);

      await service.getRoomMessages(userId, roomId, 50);

      expect(chatRoomsRepository.findOne).toHaveBeenCalledWith({
        _id: roomId,
        participants: userId,
      });
      expect(messagesRepository.getRoomMessages).toHaveBeenCalledWith(
        roomId,
        50,
        undefined,
      );
    });

    it('refuses messages to a non-member', async () => {
      chatRoomsRepository.findOne.mockResolvedValue(null);

      await expect(service.getRoomMessages(userId, roomId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(messagesRepository.getRoomMessages).not.toHaveBeenCalled();
    });

    it('rejects a malformed room id or cursor with 400, not a CastError', async () => {
      await expect(service.getRoomMessages(userId, 'nope')).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        service.getRoomMessages(userId, roomId, 50, 'nope'),
      ).rejects.toThrow(BadRequestException);
      expect(chatRoomsRepository.findOne).not.toHaveBeenCalled();
    });

    it("syncStatuses looks only in the caller's rooms", async () => {
      const rooms = [
        { _id: new Types.ObjectId() },
        { _id: new Types.ObjectId() },
      ];
      chatRoomsRepository.getUserRoomIds.mockResolvedValue(rooms);

      await service.syncStatuses(userId, ['c1']);

      expect(chatRoomsRepository.getUserRoomIds).toHaveBeenCalledWith(userId);
      expect(messagesRepository.fetchStatusesByClientIds).toHaveBeenCalledWith(
        ['c1'],
        [rooms[0]._id, rooms[1]._id],
      );
    });

    it('syncStatuses returns nothing for a user in no room', async () => {
      chatRoomsRepository.getUserRoomIds.mockResolvedValue([]);

      await expect(service.syncStatuses(userId, ['c1'])).resolves.toEqual([]);
      expect(
        messagesRepository.fetchStatusesByClientIds,
      ).not.toHaveBeenCalled();
    });
  });
});
