import { Types } from 'mongoose';
import { MessagesRepository } from './messages.repository';
import { MessageStatus, MessageType } from './schemas/message.schema';

describe('MessagesRepository receipts', () => {
  const roomId = new Types.ObjectId().toHexString();
  const userId = new Types.ObjectId().toHexString();
  const ids = ['c1', 'c2'];

  let updateMany: jest.Mock;
  let repository: MessagesRepository;

  beforeEach(() => {
    updateMany = jest.fn().mockReturnValue({
      exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    });
    repository = new MessagesRepository({ updateMany } as never);
  });

  const scope = {
    chatRoomId: new Types.ObjectId(roomId),
    clientMessageId: { $in: ids },
    senderId: { $ne: new Types.ObjectId(userId) },
  };

  describe('markDelivered', () => {
    it('records the recipient on every matched message in the room, excluding their own', async () => {
      await repository.markDelivered(roomId, ids, userId);

      expect(updateMany).toHaveBeenNthCalledWith(1, scope, {
        $addToSet: { deliveredTo: userId },
      });
    });

    it('promotes the status only from pending/sent, so a late ack never demotes "read"', async () => {
      await repository.markDelivered(roomId, ids, userId);

      expect(updateMany).toHaveBeenNthCalledWith(
        2,
        {
          ...scope,
          status: { $in: [MessageStatus.PENDING, MessageStatus.SENT] },
        },
        { $set: { status: MessageStatus.DELIVERED } },
      );
      expect(updateMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('markRead', () => {
    it('sets "read" and records the reader in the room, excluding their own messages', async () => {
      await repository.markRead(roomId, ids, userId);

      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith(scope, {
        $addToSet: { readBy: userId, deliveredTo: userId },
        $set: { status: MessageStatus.READ },
      });
    });

    it('in a group, records the reader but sets "read" only once all members have read', async () => {
      await repository.markRead(roomId, ids, userId, 3);

      expect(updateMany).toHaveBeenCalledTimes(3);
      expect(updateMany).toHaveBeenNthCalledWith(1, scope, {
        $addToSet: { readBy: userId, deliveredTo: userId },
      });
      expect(updateMany).toHaveBeenNthCalledWith(
        2,
        {
          ...scope,
          status: { $in: [MessageStatus.PENDING, MessageStatus.SENT] },
        },
        { $set: { status: MessageStatus.DELIVERED } },
      );
      expect(updateMany).toHaveBeenNthCalledWith(
        3,
        { ...scope, 'readBy.2': { $exists: true } },
        { $set: { status: MessageStatus.READ } },
      );
    });
  });

  describe('replaceNumberInSystemMessages', () => {
    it('replaces every mention of the number, but not a longer number that contains it', async () => {
      const message = {
        _id: new Types.ObjectId(),
        content: '+966501 added +9665012, +966501',
      };
      const exec = jest.fn().mockResolvedValue([message]);
      const lean = jest.fn(() => ({ exec }));
      const select = jest.fn(() => ({ lean }));
      const find = jest.fn(() => ({ select }));
      const updateOne = jest.fn(() => ({ exec: jest.fn() }));
      const repo = new MessagesRepository({ find, updateOne } as never);

      await repo.replaceNumberInSystemMessages('+966501', 'Deleted account');

      expect(find).toHaveBeenCalledWith({
        messageType: MessageType.SYSTEM,
        content: { $regex: '\\+966501(?![0-9])' },
      });
      expect(updateOne).toHaveBeenCalledTimes(1);
      expect(updateOne).toHaveBeenCalledWith(
        { _id: message._id },
        {
          $set: { content: 'Deleted account added +9665012, Deleted account' },
        },
        { timestamps: false },
      );
    });
  });

  describe('fetchStatusesByClientIds', () => {
    it('looks only in the given rooms', async () => {
      const exec = jest.fn().mockResolvedValue([]);
      const lean = jest.fn(() => ({ exec }));
      const select = jest.fn(() => ({ lean }));
      const find = jest.fn(() => ({ select }));
      const repo = new MessagesRepository({ find } as never);
      const rooms = [new Types.ObjectId()];

      await repo.fetchStatusesByClientIds(['c1'], rooms);

      expect(find).toHaveBeenCalledWith({
        clientMessageId: { $in: ['c1'] },
        chatRoomId: { $in: rooms },
      });
    });
  });
});
