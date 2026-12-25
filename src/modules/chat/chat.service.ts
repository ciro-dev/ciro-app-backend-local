import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { unlink } from 'fs/promises';
import { Types } from 'mongoose';
import { ChatRoomDocument, ChatRoomType } from './schemas/chat-room.schema';
import { MessageDocument, MessageType } from './schemas/message.schema';
import { SendMessageDto } from './dto/send-message.dto';
import {
  CreateGroupDto,
  AddParticipantsDto,
  RemoveParticipantDto,
  UpdateGroupDto,
} from './dto/group.dto';
import { CHAT_CONFIG } from './chat.config';
import { chatFilePath } from './chat-media';
import { ChatRoomsRepository } from './chat-rooms.repository';
import { MessagesRepository } from './messages.repository';
import { PhoneLookupLimit } from '../users/phone-lookup-limit.service';
import { UsersRepository } from '../users/users.repository';
import { DELETED_USER_NAME } from '../users/deleted-user';

@Injectable()
export class ChatService {
  constructor(
    private readonly chatRoomsRepository: ChatRoomsRepository,
    private readonly messagesRepository: MessagesRepository,
    private readonly usersRepository: UsersRepository,
    private readonly phoneLookups: PhoneLookupLimit,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────────
  // Private Rooms
  // ─────────────────────────────────────────────────────────────────────────────

  async createPrivateRoom(
    userA: string,
    userB: string,
  ): Promise<ChatRoomDocument> {
    const existing = await this.chatRoomsRepository.findPrivateRoom(
      userA,
      userB,
    );
    if (existing) return existing;

    const participants = [new Types.ObjectId(userA), new Types.ObjectId(userB)];
    return this.chatRoomsRepository.create({ type: 'PRIVATE', participants });
  }

  /**
   * Resolves (finds or creates) a private 1-on-1 chat room between the requester
   * and a target user identified by phone number. Safe to call multiple times —
   * returns the same room if one already exists. After a block the old room
   * can still be opened and read, but no new one is made (403).
   *
   * When `isNew`, the target must hear of the room (`broadcastNewChatRoom`):
   * their app ignores messages of a chat it does not know.
   */
  async resolvePrivateRoom(
    requesterId: string,
    targetUserId: string,
  ): Promise<{
    roomId: string;
    room: ChatRoomDocument;
    isNew: boolean;
    targetId: string;
  }> {
    // 1. Look up target user by phone number
    const targetUser = await this.usersRepository.findById(targetUserId);
    if (!targetUser) {
      throw new NotFoundException(
        `User with ID "${targetUserId}" is not registered.`,
      );
    }

    const targetId = targetUser._id.toString();

    if (targetId === requesterId) {
      throw new BadRequestException('You cannot start a chat with yourself.');
    }

    // 2. Find existing private room or create a new one
    let room = await this.chatRoomsRepository.findPrivateRoom(
      requesterId,
      targetId,
    );
    let isNew = false;
    if (!room) {
      if (await this.isBlockedBetween(requesterId, targetId)) {
        throw new ForbiddenException('You cannot start a chat with this user.');
      }
      const participants = [
        new Types.ObjectId(requesterId),
        new Types.ObjectId(targetId),
      ];
      room = await this.chatRoomsRepository.withMembers(
        await this.chatRoomsRepository.create({
          type: ChatRoomType.PRIVATE,
          participants,
        }),
      );
      isNew = true;
    }

    return { roomId: room._id.toString(), room, isNew, targetId };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Messages
  // ─────────────────────────────────────────────────────────────────────────────

  async saveMessage(
    senderId: string,
    payload: SendMessageDto,
    extra?: {
      statusRef?: {
        statusId: Types.ObjectId;
        statusAuthorId: Types.ObjectId;
        expiresAt: Date;
      };
    },
  ): Promise<{ message: MessageDocument; isNew: boolean }> {
    const room = await this.chatRoomsRepository.findById(payload.chatRoomId);
    if (!room) throw new NotFoundException('Chat room not found');
    this.assertIsParticipant(room, senderId);

    // ── Idempotency guard ────────────────────────────────────────────────────
    // If this clientMessageId already exists in MongoDB the client is retrying
    // after a lost acknowledgment. Return the existing document without saving
    // or broadcasting again — the gateway will still emit messageSent so the
    // client knows the ACK was received.
    if (payload.clientMessageId) {
      const existing = await this.messagesRepository.findByClientMessageId(
        payload.clientMessageId,
      );
      if (existing) {
        if (existing.senderId.toString() !== senderId) {
          throw new ForbiddenException('This message id is already in use.');
        }
        return { message: existing, isNew: false };
      }
    }

    if (room.type === ChatRoomType.PRIVATE) {
      const other = room.participants.find((p) => p.toString() !== senderId);
      if (other && (await this.isBlockedBetween(senderId, other.toString()))) {
        throw new ForbiddenException('You cannot write to this user.');
      }
    }

    const savedMessage = await this.messagesRepository.create({
      chatRoomId: new Types.ObjectId(payload.chatRoomId),
      senderId: new Types.ObjectId(senderId),
      content: payload.content ?? '',
      clientMessageId: payload.clientMessageId,
      messageType: payload.type ?? MessageType.TEXT,
      fileUrl: payload.fileUrl,
      metadata: payload.metadata,
      ...(extra?.statusRef && { statusRef: extra.statusRef }),
    });

    await this.chatRoomsRepository.updateLastMessage(
      payload.chatRoomId,
      savedMessage._id.toString(),
    );

    // Populate senderId with { _id, name, phoneNumber } so the live socket
    // emit carries the sender's display name & phone — matches the shape of
    // messages returned by REST fetches and lets the client render the
    // group-bubble label without an extra round-trip.
    const populated = await savedMessage.populate(
      'senderId',
      'name phoneNumber',
    );

    return { message: populated, isNew: true };
  }

  /** Saves a SYSTEM message (e.g. "User X created the group"). No sender. */
  private async saveSystemMessage(
    roomId: string,
    content: string,
  ): Promise<void> {
    const message = await this.messagesRepository.create({
      chatRoomId: new Types.ObjectId(roomId),
      senderId: new Types.ObjectId('000000000000000000000000'), // sentinel ObjectId for system
      content,
      messageType: MessageType.SYSTEM,
    });
    await this.chatRoomsRepository.updateLastMessage(
      roomId,
      message._id.toString(),
    );
  }

  async getUserRooms(userId: string, limit = 20, cursor?: string) {
    return this.chatRoomsRepository.getUserRooms(userId, limit, cursor);
  }

  /** Lightweight version for the WS Gateway — only fetches _id fields. */
  async getUserRoomsForSocket(userId: string) {
    return this.chatRoomsRepository.getUserRoomIds(userId);
  }

  async getRoomById(roomId: string): Promise<ChatRoomDocument | null> {
    return this.chatRoomsRepository.findById(roomId);
  }

  /** A room's messages, for its members only (403 otherwise). */
  async getRoomMessages(
    userId: string,
    roomId: string,
    limit = 50,
    cursor?: string,
  ) {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new BadRequestException('Invalid room id');
    }
    if (cursor && !Types.ObjectId.isValid(cursor)) {
      throw new BadRequestException('Invalid cursor');
    }
    const room = await this.chatRoomsRepository.findOne({
      _id: roomId,
      participants: userId,
    });
    if (!room) {
      throw new ForbiddenException(
        'Unauthorized to read messages in this room',
      );
    }
    return this.messagesRepository.getRoomMessages(roomId, limit, cursor);
  }

  /** Appends the reader's userId to `readBy` on each message (idempotent via $addToSet).
   *  For GROUP rooms also returns readByCount and participantCount so the Flutter client
   *  can gate the blue-tick promotion correctly (all members must read). */
  async markMessagesRead(
    userId: string,
    roomId: string,
    messageIds: string[],
  ): Promise<{ readByCount?: number; participantCount?: number }> {
    const room = await this.chatRoomsRepository.findOne({
      _id: roomId,
      participants: userId,
    });

    if (!room) {
      throw new ForbiddenException(
        'Unauthorized to read messages in this room',
      );
    }

    if (room.type !== ChatRoomType.GROUP) {
      await this.messagesRepository.markRead(roomId, messageIds, userId);
      return {};
    }

    // Participant count excludes the original sender — use total participants - 1.
    // A group message is "read" only once all of them have read it.
    const participantCount = Math.max((room.participants?.length ?? 1) - 1, 1);
    await this.messagesRepository.markRead(
      roomId,
      messageIds,
      userId,
      participantCount,
    );

    // Fetch updated readBy count for the first message (representative sample)
    const msg = await this.messagesRepository.findOne({
      clientMessageId: messageIds[0],
    });
    const readByCount = msg ? (msg.readBy?.length ?? 0) : 0;
    return { readByCount, participantCount };
  }

  async markMessagesDelivered(
    userId: string,
    roomId: string,
    messageIds: string[],
  ) {
    const room = await this.chatRoomsRepository.findOne({
      _id: roomId,
      participants: userId,
    });

    if (!room) {
      throw new ForbiddenException(
        'Unauthorized to mark messages as delivered in this room',
      );
    }

    return this.messagesRepository.markDelivered(roomId, messageIds, userId);
  }

  /** Statuses of the given messages, limited to rooms [userId] is in. */
  async syncStatuses(userId: string, clientMessageIds: string[]) {
    const rooms = await this.chatRoomsRepository.getUserRoomIds(userId);
    if (rooms.length === 0) return [];
    return this.messagesRepository.fetchStatusesByClientIds(
      clientMessageIds,
      rooms.map((room) => room._id),
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Group Management
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Creates a GROUP chat room. The creator is automatically added as both
   * a participant and the first admin.
   */
  async createGroup(
    creatorPhoneNumber: string,
    creatorId: string,
    dto: CreateGroupDto,
  ): Promise<ChatRoomDocument> {
    // Resolve all participant phone numbers → ObjectIds (excluding creator, handled separately)
    const participantIds = await this.resolvePhoneNumbersToObjectIds(
      creatorId,
      [creatorPhoneNumber, ...dto.participants],
    );

    const room = await this.chatRoomsRepository.create({
      type: ChatRoomType.GROUP,
      name: dto.name,
      avatarUrl: dto.avatarUrl,
      participants: participantIds,
      admins: [creatorPhoneNumber], // Creator is the first admin (stored by phone number)
    });

    await this.saveSystemMessage(
      room._id.toString(),
      `${creatorPhoneNumber} created the group "${dto.name}"`,
    );

    return this.chatRoomsRepository.withMembers(room);
  }

  /**
   * Adds new participants to a group. Requester must be an admin. Returns the
   * group and the ids of those who were not in it before.
   */
  async addParticipants(
    requesterPhoneNumber: string,
    requesterUserId: string,
    roomId: string,
    dto: AddParticipantsDto,
  ): Promise<{ room: ChatRoomDocument; addedIds: string[] }> {
    const room = await this.findGroupOrFail(roomId);
    this.assertIsAdmin(room, requesterPhoneNumber);

    const newUserIds = await this.resolvePhoneNumbersToObjectIds(
      requesterUserId,
      dto.phoneNumbersToAdd,
    );
    const updated = await this.chatRoomsRepository.addParticipants(
      roomId,
      newUserIds,
    );

    const addedList = dto.phoneNumbersToAdd.join(', ');
    await this.saveSystemMessage(
      roomId,
      `${requesterPhoneNumber} added ${addedList}`,
    );

    const before = new Set(room.participants.map((id) => id.toString()));
    return {
      room: await this.chatRoomsRepository.withMembers(updated!),
      addedIds: newUserIds
        .map((id) => id.toString())
        .filter((id) => !before.has(id)),
    };
  }

  /**
   * Removes a participant from a group. Requester must be an admin.
   * Admins cannot remove themselves via this method (use leaveGroup instead).
   */
  async removeParticipant(
    requesterPhoneNumber: string,
    roomId: string,
    dto: RemoveParticipantDto,
  ): Promise<{ room: ChatRoomDocument; removedUserId: string }> {
    const room = await this.findGroupOrFail(roomId);
    this.assertIsAdmin(room, requesterPhoneNumber);

    if (dto.phoneNumberToRemove === requesterPhoneNumber) {
      throw new BadRequestException(
        'Admins cannot remove themselves. Use the /leave endpoint instead.',
      );
    }

    const targetUser = await this.usersRepository.findByPhoneNumber(
      dto.phoneNumberToRemove,
    );
    if (!targetUser)
      throw new NotFoundException(
        `User "${dto.phoneNumberToRemove}" not found.`,
      );

    const updated = await this.chatRoomsRepository.removeParticipant(
      roomId,
      targetUser._id,
    );

    // If the removed user was also an admin, strip that too
    if (room.admins.includes(dto.phoneNumberToRemove)) {
      await this.chatRoomsRepository.removeAdmin(
        roomId,
        dto.phoneNumberToRemove,
      );
    }

    await this.saveSystemMessage(
      roomId,
      `${requesterPhoneNumber} removed ${dto.phoneNumberToRemove}`,
    );

    return { room: updated!, removedUserId: targetUser._id.toString() };
  }

  /**
   * Removes the requester from the group. If they are the last admin, promotes
   * the earliest-joining remaining participant (participants[0] in insertion order).
   */
  async leaveGroup(
    requesterPhoneNumber: string,
    requesterUserId: string,
    roomId: string,
  ): Promise<{ message: string; newAdmin: string | null }> {
    const room = await this.findGroupOrFail(roomId);
    this.assertIsParticipant(room, requesterUserId);

    const isAdmin = room.admins.includes(requesterPhoneNumber);
    const isLastAdmin = isAdmin && room.admins.length === 1;
    let newAdmin: string | null = null;

    if (isLastAdmin) {
      // Earliest-joining participant = participants[0] after excluding self
      const otherParticipants = room.participants.filter(
        (p) => p.toString() !== requesterUserId,
      );

      if (otherParticipants.length > 0) {
        // Promote the first (earliest joiner) — MongoDB preserves insertion order
        const promotedId = otherParticipants[0].toString();
        const promotedUser = await this.usersRepository.findById(promotedId);

        if (promotedUser) {
          newAdmin = promotedUser.phoneNumber;
          await this.chatRoomsRepository.addAdmin(
            roomId,
            promotedUser.phoneNumber,
          );
          await this.saveSystemMessage(
            roomId,
            `${promotedUser.phoneNumber} is now an admin (${requesterPhoneNumber} left the group)`,
          );
        }
      }

      // Strip self from admins
      await this.chatRoomsRepository.removeAdmin(roomId, requesterPhoneNumber);
    } else {
      await this.saveSystemMessage(
        roomId,
        `${requesterPhoneNumber} left the group`,
      );
    }

    // Remove from participants
    const user = await this.usersRepository.findById(requesterUserId);
    if (user) {
      await this.chatRoomsRepository.removeParticipant(roomId, user._id);
    }

    return { message: 'You have left the group.', newAdmin };
  }

  /**
   * For a deleted account: takes the user out of every group and replaces
   * their number in system messages. Their own messages stay and show the
   * anonymized user as the sender; private rooms stay too. Safe to repeat.
   *
   * [phoneNumber] is the number they had: groups list their admins by number,
   * and the user document no longer holds it.
   */
  async removeDeletedUser(userId: string, phoneNumber: string): Promise<void> {
    for (const room of await this.chatRoomsRepository.findGroupsOf(userId)) {
      const roomId = room._id.toString();
      const others = room.participants.filter((p) => p.toString() !== userId);
      const isLastAdmin =
        room.admins.includes(phoneNumber) && room.admins.length === 1;
      const newAdmin = isLastAdmin ? await this.firstPhoneNumber(others) : null;

      if (newAdmin) await this.chatRoomsRepository.addAdmin(roomId, newAdmin);
      await this.chatRoomsRepository.removeAdmin(roomId, phoneNumber);
      await this.chatRoomsRepository.removeParticipant(
        roomId,
        new Types.ObjectId(userId),
      );
      if (others.length > 0) {
        await this.saveSystemMessage(
          roomId,
          newAdmin
            ? `${newAdmin} is now an admin (${DELETED_USER_NAME} left the group)`
            : `${DELETED_USER_NAME} left the group`,
        );
      }
    }
    await this.messagesRepository.replaceNumberInSystemMessages(
      phoneNumber,
      DELETED_USER_NAME,
    );
  }

  /** The number of the first of [userIds] who still has an account. */
  private async firstPhoneNumber(
    userIds: Types.ObjectId[],
  ): Promise<string | null> {
    for (const id of userIds) {
      const user = await this.usersRepository.findById(id.toString());
      if (user) return user.phoneNumber;
    }
    return null;
  }

  /** Admin-only: update group name and/or avatarUrl. */
  async updateGroup(
    requesterPhoneNumber: string,
    roomId: string,
    dto: UpdateGroupDto,
  ): Promise<ChatRoomDocument> {
    const room = await this.findGroupOrFail(roomId);
    this.assertIsAdmin(room, requesterPhoneNumber);

    const update: Record<string, unknown> = {};
    if (dto.name !== undefined && dto.name.trim().length > 0) {
      update.name = dto.name.trim();
    }
    if (dto.avatarUrl !== undefined) {
      update.avatarUrl = dto.avatarUrl;
    }

    const updated = await this.chatRoomsRepository.findOneAndUpdate(
      { _id: roomId },
      { $set: update },
    );

    if (!updated) throw new NotFoundException('Chat room not found.');
    return updated;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Block Management
  // ─────────────────────────────────────────────────────────────────────────────

  async blockUser(userId: string, targetId: string) {
    if (userId === targetId) {
      throw new BadRequestException('You cannot block yourself');
    }

    const targetUser = await this.usersRepository.findById(targetId);
    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    await this.usersRepository.findOneAndUpdate(
      { _id: new Types.ObjectId(userId) },
      { $addToSet: { blockedUsers: new Types.ObjectId(targetId) } },
    );
    return { message: 'User blocked successfully' };
  }

  async unblockUser(userId: string, targetId: string) {
    await this.usersRepository.findOneAndUpdate(
      { _id: new Types.ObjectId(userId) },
      { $pull: { blockedUsers: new Types.ObjectId(targetId) } },
    );
    return { message: 'User unblocked successfully' };
  }

  async getBlockList(userId: string) {
    const user = await this.usersRepository.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    // Assuming we just want to return the array of ObjectIds
    return user.blockedUsers || [];
  }

  /** Who [userId] has blocked, with names: the list where they unblock them. */
  async getBlockedPeople(userId: string) {
    const ids = (await this.getBlockList(userId)).map((id) => id.toString());
    const people = await this.usersRepository.findManyByIds(ids);
    return people.map((person) => ({
      id: person._id.toString(),
      name: person.name ?? '',
      ciroId: person.ciroId ?? '',
    }));
  }

  /**
   * Whether one of the two has blocked the other. Then neither may write to,
   * call or add the other. Do not tell the user who blocked whom.
   */
  async isBlockedBetween(userA: string, userB: string): Promise<boolean> {
    return this.usersRepository.isBlockedBetween(userA, userB);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Private Helpers
  // ─────────────────────────────────────────────────────────────────────────────

  /** Finds a GROUP room or throws a 404. */
  private async findGroupOrFail(roomId: string): Promise<ChatRoomDocument> {
    const room = await this.chatRoomsRepository.findById(roomId);
    if (!room) throw new NotFoundException('Chat room not found.');
    if (room.type !== ChatRoomType.GROUP)
      throw new BadRequestException(
        'This operation is only valid for group chats.',
      );
    return room;
  }

  /** Throws 403 if [userId] is not in the room. */
  private assertIsParticipant(room: ChatRoomDocument, userId: string): void {
    if (!room.participants.some((p) => p.toString() === userId)) {
      throw new ForbiddenException('You are not in this chat.');
    }
  }

  /** Throws 403 if the given phoneNumber is not in the room's admins array. */
  private assertIsAdmin(room: ChatRoomDocument, phoneNumber: string): void {
    if (!room.admins.includes(phoneNumber)) {
      throw new ForbiddenException(
        'Only group admins can perform this action.',
      );
    }
  }

  /**
   * Resolves the phone numbers of people [requesterId] adds to a group to
   * MongoDB ObjectIds. Throws a 404 if any phone number is not found in the
   * DB, and a 403 if one of them and the requester blocked each other.
   */
  private async resolvePhoneNumbersToObjectIds(
    requesterId: string,
    phoneNumbers: string[],
  ): Promise<Types.ObjectId[]> {
    const uniqueNumbers = [...new Set(phoneNumbers)];
    await this.phoneLookups.count(requesterId, uniqueNumbers.length);
    const blocked =
      await this.usersRepository.findBlockedEitherWay(requesterId);
    const objectIds: Types.ObjectId[] = [];

    for (const phone of uniqueNumbers) {
      const user = await this.usersRepository.findByPhoneNumber(phone);
      if (!user)
        throw new NotFoundException(
          `User with phone number "${phone}" not found.`,
        );
      if (blocked.has(user._id.toString()))
        throw new ForbiddenException(
          `"${phone}" cannot be added to the group.`,
        );
      objectIds.push(user._id);
    }

    return objectIds;
  }

  // ── FR-022: Message Deletion ───────────────────────────────────────────────

  /** Finds a message by its clientMessageId for ownership + time-limit checks. */
  async getMessageByClientId(
    clientMessageId: string,
  ): Promise<MessageDocument | null> {
    return this.messagesRepository.findByClientMessageId(clientMessageId);
  }

  /**
   * "Delete for everyone": empties the message and deletes its files. Only
   * the sender may do it, and only for a while (CHAT_CONFIG). Returns the
   * room of the message, or null when it may not be deleted.
   */
  async deleteForEveryone(
    requesterId: string,
    clientMessageId: string,
  ): Promise<{ chatRoomId: string } | null> {
    const message = await this.messagesRepository.softDelete(
      clientMessageId,
      requesterId,
      CHAT_CONFIG.DELETE_WINDOW_MINUTES,
    );
    if (!message) return null;

    await this.removeFilesOf(message);
    return { chatRoomId: message.chatRoomId.toString() };
  }

  /**
   * For staff: the same for any message, whoever sent it and however old it
   * is. [id] is the `_id`. Null when it is already deleted.
   */
  async removeMessage(
    id: string,
  ): Promise<{ chatRoomId: string; clientMessageId?: string } | null> {
    const message = await this.messagesRepository.softDeleteById(id);
    if (!message) return null;

    await this.removeFilesOf(message);
    return {
      chatRoomId: message.chatRoomId.toString(),
      clientMessageId: message.clientMessageId,
    };
  }

  /**
   * For staff: deletes a group with all its messages and files. Returns the
   * people who were in it. Safe to repeat.
   */
  async deleteGroup(roomId: string): Promise<string[]> {
    const room = await this.chatRoomsRepository.findById(roomId);
    if (room?.type !== ChatRoomType.GROUP) return [];

    // One by one, and the room last: after a failure a repeat continues, and
    // no file is left without the message that names it.
    for (const id of await this.messagesRepository.findIdsWithFiles(roomId)) {
      await this.removeMessage(id);
    }
    await this.messagesRepository.deleteAllInRoom(roomId);
    await this.chatRoomsRepository.deleteRoom(roomId);
    await this.removeFile(room.avatarUrl);
    return room.participants.map(String);
  }

  private async removeFilesOf(message: MessageDocument): Promise<void> {
    await this.removeFile(message.fileUrl);
    await this.removeFile(message.metadata?.thumbnailUrl);
  }

  /**
   * Deletes a file of a deleted message, unless another message or a group
   * picture uses it. The app names the file, so without this check anyone
   * could delete another person's file with a message of their own.
   */
  private async removeFile(fileUrl: string | undefined): Promise<void> {
    const path = chatFilePath(fileUrl);
    if (!fileUrl || !path) return;
    if (await this.messagesRepository.isFileInUse(fileUrl)) return;
    if (await this.chatRoomsRepository.isAvatarInUse(fileUrl)) return;
    await unlink(path).catch(() => undefined);
  }
}
