import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Delete,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  requireRealPicture,
  uploadOptions,
} from '../../common/files/upload-options';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { CHAT_UPLOAD_DIR } from './chat-media';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  CreateGroupDto,
  AddParticipantsDto,
  RemoveParticipantDto,
  UpdateGroupDto,
} from './dto/group.dto';
import { ResolvePrivateChatDto } from './dto/resolve-private-chat.dto';
import { DeclineCallDto } from './dto/decline-call.dto';
import { MarkDeliveredHttpDto } from './dto/mark-delivered-http.dto';
import { SyncStatusesDto } from './dto/sync-statuses.dto';
import type { AuthedRequest } from '../../common/types/authed-request';

@UseGuards(JwtAuthGuard)
@Controller('chat')
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────────
  // Room & Message Queries
  // ─────────────────────────────────────────────────────────────────────────────

  @Get('rooms')
  async getUserRooms(
    @Request() req: AuthedRequest,
    @Query('limit') limit?: number,
    @Query('cursor') cursor?: string,
  ) {
    const l = limit ? parseInt(limit.toString(), 10) : 20;
    return this.chatService.getUserRooms(req.user.userId, l, cursor);
  }

  /** Members only: anyone else gets 403. */
  @Get('rooms/:roomId/messages')
  async getRoomMessages(
    @Request() req: { user: { userId: string } },
    @Param('roomId') roomId: string,
    @Query('limit') limit?: number,
    @Query('cursor') cursor?: string,
  ) {
    const l = limit ? parseInt(limit.toString(), 10) : 50;
    return this.chatService.getRoomMessages(req.user.userId, roomId, l, cursor);
  }

  /**
   * POST /chat/private/resolve
   *
   * The Flutter app calls this when a user taps a contact to start chatting.
   * It finds an existing 1-on-1 room, or creates one if none exists.
   * Returns the roomId which the app uses to navigate to the chat screen.
   */
  @Post('private/resolve')
  @HttpCode(HttpStatus.OK)
  async resolvePrivateChat(
    @Request() req: AuthedRequest,
    @Body() dto: ResolvePrivateChatDto,
  ) {
    const { roomId, room, isNew, targetId } =
      await this.chatService.resolvePrivateRoom(req.user.userId, dto.userId);

    // Notify the other participant so their socket joins the room and their
    // chat list updates immediately — without this, the first message sent
    // into a brand-new room has no subscriber on the receiving end and only
    // arrives once they separately refresh/reconnect.
    if (isNew) {
      await this.chatGateway.broadcastNewChatRoom([targetId], roomId, {
        room,
      });
    }

    return { roomId, room };
  }

  /**
   * POST /chat/messages/delivered
   *
   * The app's background push handler calls this when a message push arrives
   * and there is no socket (app closed or in the background). Marks the
   * messages delivered for the caller, under the same rules as the
   * `markDelivered` socket event, and tells the sender via `messageDelivered`.
   * A caller who is not in the room gets 403.
   */
  @Post('messages/delivered')
  @HttpCode(HttpStatus.OK)
  async markDelivered(
    @Request() req: { user: { userId: string } },
    @Body() dto: MarkDeliveredHttpDto,
  ) {
    const ids = [
      ...new Set([
        ...(dto.clientMessageIds ?? []),
        ...(dto.clientMessageId ? [dto.clientMessageId] : []),
      ]),
    ];
    if (ids.length === 0) {
      throw new BadRequestException(
        'clientMessageId or clientMessageIds is required',
      );
    }

    const userId = req.user.userId;
    await this.chatService.markMessagesDelivered(userId, dto.chatRoomId, ids);
    this.chatGateway.emitDelivered(dto.chatRoomId, ids, userId);

    return { chatRoomId: dto.chatRoomId, clientMessageIds: ids };
  }

  /**
   * POST /chat/calls/decline
   *
   * The same as the `rejectCall` socket event, for a phone where somebody
   * declines while the app is closed. A call that no longer rings is no error.
   */
  @Post('calls/decline')
  @HttpCode(HttpStatus.OK)
  declineCall(
    @Request() req: { user: { userId: string } },
    @Body() dto: DeclineCallDto,
  ) {
    const declined = this.chatGateway.declineCall(req.user.userId, dto.callId);
    return { declined };
  }

  /** Statuses of the caller's messages; messages in other rooms are left out. */
  @Post('messages/sync-statuses')
  @HttpCode(HttpStatus.OK)
  async syncStatuses(
    @Request() req: { user: { userId: string } },
    @Body() dto: SyncStatusesDto,
  ) {
    return this.chatService.syncStatuses(req.user.userId, dto.clientMessageIds);
  }

  /**
   * POST /chat/upload
   *
   * Accepts a single file (image, audio, document) via multipart/form-data.
   * The file is saved to /uploads on disk and served as a static asset.
   * Web pages (HTML, SVG, XML) are refused, and unknown types are stored as
   * `.bin`: see upload-options.ts.
   *
   * Flutter flow:
   *   1. Call this endpoint FIRST to get a fileUrl.
   *   2. Emit the sendMessage socket event with type + fileUrl + metadata.
   *
   * Returns: { fileUrl: '/uploads/<uuid>.<ext>', fileName, fileSize, mimeType }
   */
  @Post('upload')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor(
      'file',
      uploadOptions({
        folder: CHAT_UPLOAD_DIR,
        // Images, audio, video, pdf, office docs, plain text
        types:
          /^(image|audio|video)\/.+$|application\/(pdf|msword|vnd\.openxmlformats|octet-stream)|text\/.+/,
        maxBytes: 20 * 1024 * 1024, // 20 MB hard cap
      }),
    ),
  )
  async uploadFile(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    await requireRealPicture(file);
    return {
      fileUrl: `/uploads/${file.filename}`,
      fileName: file.originalname,
      fileSize: file.size,
      mimeType: file.mimetype,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Block Management
  // ─────────────────────────────────────────────────────────────────────────────

  @Post('block/:targetId')
  @HttpCode(HttpStatus.OK)
  async blockUser(
    @Request() req: AuthedRequest,
    @Param('targetId') targetId: string,
  ) {
    return this.chatService.blockUser(req.user.userId, targetId);
  }

  @Delete('block/:targetId')
  @HttpCode(HttpStatus.OK)
  async unblockUser(
    @Request() req: AuthedRequest,
    @Param('targetId') targetId: string,
  ) {
    return this.chatService.unblockUser(req.user.userId, targetId);
  }

  @Get('block-list')
  async getBlockList(@Request() req: AuthedRequest) {
    return this.chatService.getBlockList(req.user.userId);
  }

  @Get('blocked-people')
  getBlockedPeople(@Request() req: AuthedRequest) {
    return this.chatService.getBlockedPeople(req.user.userId);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Group Management
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * POST /chat/group/create
   * Creates a new group chat. The authenticated user becomes the first admin.
   */
  @Post('group/create')
  @HttpCode(HttpStatus.CREATED)
  async createGroup(
    @Request() req: AuthedRequest,
    @Body() dto: CreateGroupDto,
  ) {
    const { userId, phoneNumber } = req.user;
    const group = await this.chatService.createGroup(phoneNumber, userId, dto);

    // Notify the other participants (creator already has the room in their
    // response). The gateway also joins their live sockets to the new room
    // so subsequent messages arrive immediately.
    const otherParticipantIds = (group.participants as unknown[])
      .map((p) => participantIdOf(p))
      .filter((id) => id && id !== userId);

    if (otherParticipantIds.length > 0) {
      await this.chatGateway.broadcastNewChatRoom(
        otherParticipantIds,
        group._id.toString(),
        { room: group },
      );
    }

    return {
      message: `Group "${dto.name}" created successfully.`,
      data: group,
    };
  }

  /**
   * POST /chat/group/:roomId/add
   * Adds one or more participants to the group. Requester must be an admin.
   */
  @Post('group/:roomId/add')
  @HttpCode(HttpStatus.OK)
  async addParticipants(
    @Request() req: AuthedRequest,
    @Param('roomId') roomId: string,
    @Body() dto: AddParticipantsDto,
  ) {
    const { userId, phoneNumber } = req.user;
    const { room, addedIds } = await this.chatService.addParticipants(
      phoneNumber,
      userId,
      roomId,
      dto,
    );
    await this.chatGateway.broadcastNewChatRoom(addedIds, roomId, { room });
    return {
      message: `${dto.phoneNumbersToAdd.length} participant(s) added.`,
      data: room,
    };
  }

  /**
   * POST /chat/group/:roomId/remove
   * Removes a participant from the group. Requester must be an admin.
   */
  @Post('group/:roomId/remove')
  @HttpCode(HttpStatus.OK)
  async removeParticipant(
    @Request() req: AuthedRequest,
    @Param('roomId') roomId: string,
    @Body() dto: RemoveParticipantDto,
  ) {
    const { phoneNumber } = req.user;
    const { room, removedUserId } = await this.chatService.removeParticipant(
      phoneNumber,
      roomId,
      dto,
    );
    await this.chatGateway.removeFromRoom(removedUserId, roomId);
    return {
      message: `${dto.phoneNumberToRemove} has been removed from the group.`,
      data: room,
    };
  }

  /**
   * POST /chat/group/:roomId/leave
   * Removes the authenticated user from the group.
   * If they are the last admin, another participant is promoted automatically.
   */
  @Post('group/:roomId/leave')
  @HttpCode(HttpStatus.OK)
  async leaveGroup(
    @Request() req: AuthedRequest,
    @Param('roomId') roomId: string,
  ) {
    const { userId, phoneNumber } = req.user;
    const result = await this.chatService.leaveGroup(
      phoneNumber,
      userId,
      roomId,
    );
    await this.chatGateway.removeFromRoom(userId, roomId);
    return result;
  }

  /**
   * PATCH /chat/group/:roomId
   * Admin-only: update group name and/or avatar URL.
   * On success, emits `chatRoomUpdated` to all room participants via socket.
   */
  @Patch('group/:roomId')
  @HttpCode(HttpStatus.OK)
  async updateGroup(
    @Request() req: AuthedRequest,
    @Param('roomId') roomId: string,
    @Body() dto: UpdateGroupDto,
  ) {
    const { phoneNumber } = req.user;
    const updated = await this.chatService.updateGroup(
      phoneNumber,
      roomId,
      dto,
    );
    this.chatGateway.broadcastRoomUpdated(roomId, {
      roomId,
      name: updated.name,
      avatarUrl: updated.avatarUrl,
    });
    return updated;
  }
}

/**
 * A participant's id as a string, whether `participants` holds ObjectIds or
 * populated user documents.
 */
function participantIdOf(p: unknown): string {
  const ref = (p as { _id?: unknown } | null | undefined)?._id ?? p;
  const id = (
    ref as { toString?: () => string } | null | undefined
  )?.toString?.();
  return id ?? String(p);
}
