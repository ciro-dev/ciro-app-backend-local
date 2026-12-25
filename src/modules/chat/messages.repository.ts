import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository';
import {
  Message,
  MessageDocument,
  MessageStatus,
  MessageType,
} from './schemas/message.schema';

/** What "delete for everyone" leaves of a message. */
const EMPTY_MESSAGE = {
  $set: { isDeleted: true, content: '', waveformSamples: [] },
  $unset: { fileUrl: 1, metadata: 1 },
};

@Injectable()
export class MessagesRepository extends BaseRepository<MessageDocument> {
  constructor(
    @InjectModel(Message.name)
    private readonly messageModel: Model<MessageDocument>,
  ) {
    super(messageModel);
  }

  async getRoomMessages(
    roomId: string,
    limit: number,
    cursor?: string,
  ): Promise<MessageDocument[]> {
    const query: {
      chatRoomId: Types.ObjectId;
      _id?: { $lt: Types.ObjectId };
    } = { chatRoomId: new Types.ObjectId(roomId) };
    if (cursor) {
      query._id = { $lt: new Types.ObjectId(cursor) };
    }

    return this.messageModel
      .find(query)
      .sort({ createdAt: -1 }) // Return newest first for standard chat scroll
      .limit(limit)
      .populate('senderId', 'name phoneNumber')
      .exec();
  }

  /**
   * Only messages in [chatRoomId] that [userId] did not send: a user can
   * neither tick their own messages nor reach messages in other rooms.
   */
  private receiptFilter(
    chatRoomId: string,
    messageIds: string[],
    userId: string,
  ) {
    return {
      chatRoomId: new Types.ObjectId(chatRoomId),
      clientMessageId: { $in: messageIds },
      senderId: { $ne: new Types.ObjectId(userId) },
    };
  }

  /**
   * Idempotently records that [userId] received the messages. The status is
   * only promoted from pending/sent: "delivered" and "read" acks are sent back
   * to back and can land in either order, and a late "delivered" must never
   * turn a "read" message back into "delivered".
   */
  async markDelivered(
    chatRoomId: string,
    messageIds: string[],
    userId: string,
  ): Promise<void> {
    const filter = this.receiptFilter(chatRoomId, messageIds, userId);
    await this.messageModel
      .updateMany(filter, { $addToSet: { deliveredTo: userId } })
      .exec();
    await this.messageModel
      .updateMany(
        {
          ...filter,
          status: { $in: [MessageStatus.PENDING, MessageStatus.SENT] },
        },
        { $set: { status: MessageStatus.DELIVERED } },
      )
      .exec();
  }

  /**
   * Idempotently marks messages as read (and so also delivered) by [userId].
   *
   * [requiredReaders] is how many members must read a message before its
   * status is "read": 1 in a private room, every member but the sender in a
   * group. With 1, "read" is the highest status, so it is set without a
   * condition. In a group the status only reaches "read" once `readBy` holds
   * that many readers, so `sync-statuses` does not show blue ticks after the
   * first reader (the socket path gates on readByCount the same way).
   */
  async markRead(
    chatRoomId: string,
    messageIds: string[],
    userId: string,
    requiredReaders = 1,
  ): Promise<void> {
    const filter = this.receiptFilter(chatRoomId, messageIds, userId);
    if (requiredReaders <= 1) {
      await this.messageModel
        .updateMany(filter, {
          $addToSet: { readBy: userId, deliveredTo: userId },
          $set: { status: MessageStatus.READ },
        })
        .exec();
      return;
    }

    await this.messageModel
      .updateMany(filter, {
        $addToSet: { readBy: userId, deliveredTo: userId },
      })
      .exec();
    // Read implies delivered; never demotes "read".
    await this.messageModel
      .updateMany(
        {
          ...filter,
          status: { $in: [MessageStatus.PENDING, MessageStatus.SENT] },
        },
        { $set: { status: MessageStatus.DELIVERED } },
      )
      .exec();
    // `readBy.<n-1>` exists only when readBy has at least n readers.
    await this.messageModel
      .updateMany(
        { ...filter, [`readBy.${requiredReaders - 1}`]: { $exists: true } },
        { $set: { status: MessageStatus.READ } },
      )
      .exec();
  }

  /**
   * Finds a single message document by its client-generated UUID.
   * Used by ChatService.saveMessage() to enforce idempotency on duplicate sends.
   */
  async findByClientMessageId(
    clientMessageId: string,
  ): Promise<MessageDocument | null> {
    return this.findOne({ clientMessageId });
  }

  /** Statuses of the messages among [clientMessageIds] that are in [chatRoomIds]. */
  async fetchStatusesByClientIds(
    clientMessageIds: string[],
    chatRoomIds: Types.ObjectId[],
  ): Promise<{ clientMessageId: string; status: MessageStatus }[]> {
    return (await this.messageModel
      .find({
        clientMessageId: { $in: clientMessageIds },
        chatRoomId: { $in: chatRoomIds },
      })
      .select('clientMessageId status')
      .lean()
      .exec()) as unknown as {
      clientMessageId: string;
      status: MessageStatus;
    }[];
  }

  /**
   * Replaces a phone number by [replacement] in every system message ("X
   * added Y"), which name people by number. A longer number that only
   * contains this one is left alone. Safe to repeat.
   */
  async replaceNumberInSystemMessages(
    phoneNumber: string,
    replacement: string,
  ): Promise<void> {
    const escaped = phoneNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = `${escaped}(?![0-9])`;
    // No index on the type: this reads the whole collection, so it belongs in
    // a background job.
    const messages = await this.messageModel
      .find({
        messageType: MessageType.SYSTEM,
        content: { $regex: pattern },
      })
      .select('content')
      .lean()
      .exec();
    for (const message of messages) {
      await this.messageModel
        .updateOne(
          { _id: message._id },
          {
            $set: {
              content: message.content.replace(
                new RegExp(pattern, 'g'),
                replacement,
              ),
            },
          },
          { timestamps: false },
        )
        .exec();
    }
  }

  /** Whether a message that is not deleted still uses this file. */
  async isFileInUse(fileUrl: string): Promise<boolean> {
    const user = await this.messageModel
      .exists({
        $or: [{ fileUrl }, { 'metadata.thumbnailUrl': fileUrl }],
        isDeleted: false,
      })
      .exec();
    return user !== null;
  }

  /**
   * Empties a message of [requesterId] that is not older than
   * [windowMinutes]. Returns the message as it was before, so that the caller
   * can delete its files, or null when it may not be deleted.
   */
  async softDelete(
    clientMessageId: string,
    requesterId: string,
    windowMinutes: number,
  ): Promise<MessageDocument | null> {
    const cutoff = new Date(Date.now() - windowMinutes * 60 * 1000);
    return this.messageModel
      .findOneAndUpdate(
        {
          clientMessageId,
          senderId: new Types.ObjectId(requesterId),
          createdAt: { $gte: cutoff },
          isDeleted: false,
        },
        EMPTY_MESSAGE,
        { returnDocument: 'before' },
      )
      .exec();
  }

  /**
   * As `softDelete`, for staff: any message, at any time. [id] is the `_id`.
   * Null when it is already deleted.
   */
  async softDeleteById(id: string): Promise<MessageDocument | null> {
    return this.messageModel
      .findOneAndUpdate({ _id: id, isDeleted: false }, EMPTY_MESSAGE, {
        returnDocument: 'before',
      })
      .exec();
  }

  /** The `_id`s of the messages in a room that still have a file. */
  async findIdsWithFiles(roomId: string): Promise<string[]> {
    const messages = await this.messageModel
      .find({
        chatRoomId: new Types.ObjectId(roomId),
        fileUrl: { $exists: true },
        isDeleted: false,
      })
      .select('_id')
      .lean()
      .exec();
    return messages.map((message) => message._id.toString());
  }

  async deleteAllInRoom(roomId: string): Promise<void> {
    await this.messageModel
      .deleteMany({ chatRoomId: new Types.ObjectId(roomId) })
      .exec();
  }
}
