import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository';
import {
  ChatRoom,
  ChatRoomDocument,
  ChatRoomType,
} from './schemas/chat-room.schema';

/** The LiveKit room of a 1-to-1 call (ChatGateway.handleAcceptCall). */
const CALL_ROOM = /^call_([a-f0-9]{24})_([a-f0-9]{24})$/i;
const OBJECT_ID = /^[a-f0-9]{24}$/i;
/** What every member of a room sees of the others. */
const MEMBER_FIELDS = 'name phoneNumber';

@Injectable()
export class ChatRoomsRepository extends BaseRepository<ChatRoomDocument> {
  constructor(
    @InjectModel(ChatRoom.name)
    private readonly chatRoomModel: Model<ChatRoomDocument>,
  ) {
    super(chatRoomModel);
  }

  async findPrivateRoom(
    userA: string,
    userB: string,
  ): Promise<ChatRoomDocument | null> {
    const participants = [new Types.ObjectId(userA), new Types.ObjectId(userB)];
    return this.chatRoomModel
      .findOne({
        type: ChatRoomType.PRIVATE,
        participants: { $all: participants, $size: 2 },
      })
      .exec();
  }

  /** [room] with its members as `getUserRooms` sends them, not only ids. */
  async withMembers(room: ChatRoomDocument): Promise<ChatRoomDocument> {
    return room.populate('participants', MEMBER_FIELDS);
  }

  async getUserRooms(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<ChatRoomDocument[]> {
    const query: {
      participants: Types.ObjectId;
      _id?: { $lt: Types.ObjectId };
    } = { participants: new Types.ObjectId(userId) };
    if (cursor) {
      query._id = { $lt: new Types.ObjectId(cursor) };
    }

    return this.chatRoomModel
      .find(query)
      .sort({ updatedAt: -1 })
      .limit(limit)
      .populate('lastMessage')
      .populate('participants', MEMBER_FIELDS)
      .exec();
  }

  async updateLastMessage(roomId: string, messageId: string): Promise<void> {
    await this.chatRoomModel
      .updateOne(
        { _id: new Types.ObjectId(roomId) },
        { lastMessage: new Types.ObjectId(messageId) },
      )
      .exec();
  }

  /**
   * Whether [userId] belongs to [roomId]. Every room name that a client sends
   * must pass this check before the server joins it, writes to it or signs a
   * LiveKit token for it.
   *
   * [roomId] is a chat room id or `call_<callerId>_<receiverId>`. Any other
   * name is refused: `user:<id>` and `session:<id>` are socket rooms too, and
   * they carry another person's private events.
   */
  async isRoomMember(userId: string, roomId: unknown): Promise<boolean> {
    if (typeof roomId !== 'string') return false;

    const call = CALL_ROOM.exec(roomId);
    if (call) return call[1] === userId || call[2] === userId;

    if (!OBJECT_ID.test(roomId)) return false;
    const room = await this.findOne({ _id: roomId, participants: userId });
    return room !== null;
  }

  async findById(roomId: string): Promise<ChatRoomDocument | null> {
    return this.chatRoomModel.findById(roomId).exec();
  }

  /**
   * Returns only the _id of every room a user belongs to.
   * Used by ChatGateway on connect to auto-join socket.io rooms efficiently.
   */
  async getUserRoomIds(userId: string): Promise<{ _id: Types.ObjectId }[]> {
    return this.chatRoomModel
      .find({ participants: new Types.ObjectId(userId) })
      .select('_id')
      .lean()
      .exec();
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.chatRoomModel.deleteOne({ _id: roomId }).exec();
  }

  /** Whether a group uses this file as its picture. */
  async isAvatarInUse(avatarUrl: string): Promise<boolean> {
    return (await this.chatRoomModel.exists({ avatarUrl }).exec()) !== null;
  }

  /** The groups [userId] is a member of. */
  async findGroupsOf(userId: string): Promise<ChatRoomDocument[]> {
    return this.chatRoomModel
      .find({
        type: ChatRoomType.GROUP,
        participants: new Types.ObjectId(userId),
      })
      .exec();
  }

  /**
   * Everyone who shares a room with [userId], without [userId]. Used for
   * presence when the user shows last seen to contacts only.
   */
  async getRoomPartnerIds(userId: string): Promise<string[]> {
    const ids: Types.ObjectId[] = await this.chatRoomModel
      .distinct('participants', { participants: new Types.ObjectId(userId) })
      .exec();
    return ids.map((id) => id.toString()).filter((id) => id !== userId);
  }

  /**
   * Adds participant ObjectIds to the room using $addToSet (idempotent).
   */
  async addParticipants(
    roomId: string,
    userIds: Types.ObjectId[],
  ): Promise<ChatRoomDocument | null> {
    return this.chatRoomModel
      .findByIdAndUpdate(
        roomId,
        { $addToSet: { participants: { $each: userIds } } },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /**
   * Removes a single participant ObjectId from the room.
   */
  async removeParticipant(
    roomId: string,
    userId: Types.ObjectId,
  ): Promise<ChatRoomDocument | null> {
    return this.chatRoomModel
      .findByIdAndUpdate(
        roomId,
        { $pull: { participants: userId } },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /**
   * Removes a phone number from the admins array of a group.
   */
  async removeAdmin(
    roomId: string,
    phoneNumber: string,
  ): Promise<ChatRoomDocument | null> {
    return this.chatRoomModel
      .findByIdAndUpdate(
        roomId,
        { $pull: { admins: phoneNumber } },
        { returnDocument: 'after' },
      )
      .exec();
  }

  /**
   * Promotes a phone number to admin.
   */
  async addAdmin(
    roomId: string,
    phoneNumber: string,
  ): Promise<ChatRoomDocument | null> {
    return this.chatRoomModel
      .findByIdAndUpdate(
        roomId,
        { $addToSet: { admins: phoneNumber } },
        { returnDocument: 'after' },
      )
      .exec();
  }
}
