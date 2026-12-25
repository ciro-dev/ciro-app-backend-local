import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { randomUUID } from 'crypto';
import { StatusRepository } from './status.repository';
import { UsersRepository } from '../users/users.repository';
import { ChatService } from '../chat/chat.service';
import { ChatGateway } from '../chat/chat.gateway';
import { coarsen } from '../map/map.service';
import { PushService } from '../notifications/push.service';
import {
  FULLY_VISIBLE,
  ProfileVisibility,
  UserSettingsReader,
} from '../users/settings/user-settings.reader';
import { PrivacyAudience } from '../users/schemas/user.schema';
import { MessageType } from '../chat/schemas/message.schema';
import { SendMessageDto } from '../chat/dto/send-message.dto';
import { CreateStatusDto } from './dto/create-status.dto';
import { ReactStatusDto } from './dto/react-status.dto';
import { ReplyStatusDto } from './dto/reply-status.dto';
import {
  StatusContentType,
  StatusDocument,
  StatusPrivacy,
} from './schemas/status.schema';

@Injectable()
export class StatusService {
  constructor(
    private readonly statusRepository: StatusRepository,
    private readonly usersRepository: UsersRepository,
    @Inject(forwardRef(() => ChatService))
    private readonly chatService: ChatService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    private readonly pushService: PushService,
    // The author's privacy settings: "status" gates who sees their statuses
    // at all (on top of each status's own audience), "profile photo" gates
    // avatars. Optional for older test setups: without it nothing is hidden.
    @Optional() private readonly settingsReader?: UserSettingsReader,
  ) {}

  /** What [viewerId] may see of each of [ownerIds]. Empty without a reader. */
  private async visibilityFor(
    viewerId: string,
    ownerIds: string[],
  ): Promise<Map<string, ProfileVisibility>> {
    if (!this.settingsReader || ownerIds.length === 0) return new Map();
    return this.settingsReader.visibilityFor(viewerId, ownerIds);
  }

  /** Avatar of [ownerId] as [viewerId] may see it ('' when hidden). */
  private async avatarFor(
    viewerId: string,
    ownerId: string,
    avatarUrl: string | undefined,
  ): Promise<string> {
    if (!avatarUrl) return '';
    if (!this.settingsReader) return avatarUrl;
    const v = await this.settingsReader.visibilityOf(viewerId, ownerId);
    return v.profilePhoto ? avatarUrl : '';
  }

  async createStatus(
    userId: string,
    dto: CreateStatusDto,
    file?: Express.Multer.File,
  ): Promise<{ status: Record<string, unknown>; isNew: boolean }> {
    const existing = await this.statusRepository.findByClientStatusId(
      dto.clientStatusId,
    );
    if (existing) {
      // A repeated request of the author. The id comes from the app, so never
      // answer with the status of another person who used the same one.
      if (authorIdOf(existing) !== userId) {
        throw new ConflictException('This clientStatusId is already used');
      }
      await existing.populate('authorId', 'name avatarUrl');
      return { status: this.toStatusJson(existing, userId), isNew: false };
    }

    if (dto.contentType === StatusContentType.TEXT) {
      if (!dto.textContent) {
        throw new BadRequestException(
          'textContent is required for text statuses',
        );
      }
    } else if (!file) {
      throw new BadRequestException(
        'A media file is required for this content type',
      );
    }

    let audience: Types.ObjectId[] = [];
    if (dto.privacy === StatusPrivacy.PRIVATE) {
      if (!dto.audience?.length) {
        throw new BadRequestException(
          'audience is required for private statuses',
        );
      }
      const mutualContactIds =
        await this.usersRepository.findMutualContactIds(userId);
      if (
        !this.statusRepository.isAudienceSubsetOfMutualContacts(
          dto.audience,
          mutualContactIds,
        )
      ) {
        throw new BadRequestException(
          'audience must be a subset of mutual contacts',
        );
      }
      audience = dto.audience.map((id) => new Types.ObjectId(id));
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const _id = new Types.ObjectId();
    const mediaUrl = file
      ? `/status/media/${_id.toString()}/${file.filename}`
      : undefined;

    const created = await this.statusRepository.create({
      _id,
      authorId: new Types.ObjectId(userId),
      clientStatusId: dto.clientStatusId,
      contentType: dto.contentType,
      textContent: dto.textContent,
      mediaUrl,
      mimeType: file?.mimetype,
      backgroundColor: dto.backgroundColor,
      fontStyle: dto.fontStyle,
      musicTrackId: dto.musicTrackId,
      caption: dto.caption,
      privacy: dto.privacy,
      audience,
      expiresAt,
    });

    if (dto.privacy === StatusPrivacy.PRIVATE) {
      await this.usersRepository.updateOne(
        { _id: userId },
        {
          $set: { defaultStatusAudience: audience },
        },
      );
    }

    await created.populate('authorId', 'name avatarUrl');
    await this.fanOutStatusReceived(created);

    if (dto.privacy === StatusPrivacy.SHOW_ON_MAP) {
      // Pin location = device's GPS at post time, not whatever stale
      // `location` the user last shared — also flips isSharingLocation so
      // the pin surfaces on the Following tab (authorized contacts), not
      // just Explore. Without this, broadcastExploreStatusAdded silently
      // no-ops for authors who never previously shared a location.
      if (dto.longitude !== undefined && dto.latitude !== undefined) {
        await this.usersRepository.updateOne(
          { _id: userId },
          {
            $set: {
              location: {
                type: 'Point',
                coordinates: [dto.longitude, dto.latitude],
              },
              locationUpdatedAt: new Date(),
              isSharingLocation: true,
            },
          },
        );
      }
      await this.broadcastExploreStatusAdded(userId);
    }

    return { status: this.toStatusJson(created, userId), isNew: true };
  }

  /**
   * 018-snap-map-realtime: a new "Show on Map" status should appear live on
   * viewers' Explore tab, the same way live location works for Following —
   * without this, the pin only shows up after the viewer leaves and reopens
   * Explore (the next full REST refresh). Broadcast server-wide (Explore has
   * no contact-gating, unlike Following), except to people in a block with
   * the author. It reaches strangers, so always coarse coordinates and never
   * the phone number, since a single broadcast can't differ per viewer like
   * the REST endpoint does — the client backfills via its own next Explore
   * reload if it turns out the viewer is a contact.
   */
  private async broadcastExploreStatusAdded(authorId: string): Promise<void> {
    const author = await this.usersRepository.findById(authorId);
    if (!author?.location?.coordinates || author.isGhostMode) return;
    const [lng, lat] = author.location.coordinates;

    // A server-wide emit reaches people the author never chose, so the photo
    // and online state go in only if the author shows them to `everyone`.
    // The pin itself is the author's explicit "Show on Map" choice: only a
    // "status: nobody" setting stops it (same rule as MapService Explore).
    let visibility = FULLY_VISIBLE;
    if (this.settingsReader) {
      if (
        (await this.settingsReader.audienceOf(authorId, 'status')) ===
        PrivacyAudience.NOBODY
      ) {
        return;
      }
      visibility =
        (await this.settingsReader.publicVisibilityFor([authorId])).get(
          authorId,
        ) ?? FULLY_VISIBLE;
    }

    const blocked = await this.usersRepository.findBlockedEitherWay(authorId);
    this.chatGateway.server
      .except([...blocked].map((id) => `user:${id}`))
      .emit('exploreStatusAdded', {
        _id: authorId,
        name: author.name,
        ciroId: author.ciroId,
        avatarUrl: visibility.profilePhoto ? author.avatarUrl : '',
        isOnline: visibility.lastSeen && author.isOnline === true,
        location: {
          type: 'Point',
          coordinates: [coarsen(lng), coarsen(lat)],
        },
        locationUpdatedAt: (
          author.locationUpdatedAt ?? new Date()
        ).toISOString(),
        sharedGroupIds: [],
        isCoarse: true,
        hasActiveStatus: true,
      });
  }

  async getFeed(userId: string): Promise<Record<string, unknown>[]> {
    const statuses = await this.statusRepository.findFeedForUser(userId);
    const visibility = await this.visibilityFor(userId, [
      ...new Set(statuses.map((s) => authorIdOf(s))),
    ]);
    return statuses
      .filter((s) => (visibility.get(authorIdOf(s)) ?? FULLY_VISIBLE).status)
      .map((s) => this.toStatusJson(s, userId, visibility.get(authorIdOf(s))));
  }

  async getViewers(
    statusId: string,
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const status = await this.statusRepository.findActiveById(statusId);
    if (!status) throw new NotFoundException('Status not found');
    if (status.authorId.toString() !== userId) throw new ForbiddenException();

    const populated =
      await this.statusRepository.findViewersByStatusId(statusId);
    const views = (populated?.views ?? []).map((view) => {
      const viewer = refFields(view.userId);
      return {
        userId: refId(view.userId),
        name: viewer.name ?? '',
        avatarUrl: viewer.avatarUrl ?? '',
        viewedAt: view.viewedAt,
      };
    });
    // The author sees each viewer's photo only if that viewer allows it.
    const visibility = await this.visibilityFor(
      userId,
      views.map((v) => v.userId),
    );
    return views.map((v) => {
      if (visibility.get(v.userId)?.profilePhoto === false) v.avatarUrl = '';
      return v;
    });
  }

  async getReactions(
    statusId: string,
    userId: string,
  ): Promise<Record<string, unknown>[]> {
    const status = await this.statusRepository.findActiveById(statusId);
    if (!status) throw new NotFoundException('Status not found');
    if (status.authorId.toString() !== userId) throw new ForbiddenException();

    const populated =
      await this.statusRepository.findReactionsByStatusId(statusId);
    return (populated?.reactions ?? []).map((r) => {
      // `userId` is populated with the reactor's user, or left as an id.
      const reactorId = refFields(r.userId)._id;
      return {
        userId: reactorId ? reactorId.toString() : r.userId.toString(),
        reaction: r.reaction,
        createdAt: r.createdAt,
      };
    });
  }

  async recordView(statusId: string, viewerId: string): Promise<void> {
    const status = await this.statusRepository.findActiveById(statusId);
    if (!status) return;
    if (status.authorId.toString() === viewerId) return;
    if (!(await this.isPermittedToView(status, viewerId))) return;

    const viewedAt = new Date();
    const updated = await this.statusRepository.upsertView(
      statusId,
      viewerId,
      viewedAt,
    );
    if (!updated) return; // already viewed - first viewedAt wins

    const viewer = await this.usersRepository.findById(viewerId);
    const authorId = status.authorId.toString();
    this.chatGateway.server.to(`user:${authorId}`).emit('statusViewerAdded', {
      statusId,
      viewer: {
        userId: viewerId,
        name: viewer?.name ?? '',
        avatarUrl: await this.avatarFor(authorId, viewerId, viewer?.avatarUrl),
      },
      viewedAt,
    });
  }

  async react(
    statusId: string,
    userId: string,
    dto: ReactStatusDto,
  ): Promise<{ statusId: string; reaction: string }> {
    const status = await this.checkVisibilityOrThrow(statusId, userId);
    const createdAt = new Date();
    await this.statusRepository.upsertReaction(
      statusId,
      userId,
      dto.reaction,
      createdAt,
    );

    if (status.authorId.toString() !== userId) {
      const reactor = await this.usersRepository.findById(userId);
      const reactorName = reactor?.name ?? '';
      const authorId = status.authorId.toString();
      this.chatGateway.server.to(`user:${authorId}`).emit('statusReacted', {
        statusId,
        reaction: dto.reaction,
        from: {
          userId,
          name: reactorName,
          avatarUrl: await this.avatarFor(authorId, userId, reactor?.avatarUrl),
        },
        createdAt,
      });

      await this.pushService.notifyStatusReaction(status.authorId.toString(), {
        reactorName,
        statusId,
      });
    }

    return { statusId, reaction: dto.reaction };
  }

  async reply(statusId: string, userId: string, dto: ReplyStatusDto) {
    const status = await this.checkVisibilityOrThrow(statusId, userId);
    const authorId = status.authorId.toString();

    const { roomId, room, isNew } = await this.chatService.resolvePrivateRoom(
      userId,
      authorId,
    );
    if (isNew) {
      await this.chatGateway.broadcastNewChatRoom([authorId, userId], roomId, {
        room,
      });
    }

    const { message } = await this.chatService.saveMessage(
      userId,
      {
        chatRoomId: roomId,
        content: dto.message,
        clientMessageId: randomUUID(),
        type: MessageType.TEXT,
      } as SendMessageDto,
      {
        statusRef: {
          statusId: status._id,
          statusAuthorId: status.authorId,
          expiresAt: status.expiresAt,
        },
      },
    );

    this.chatGateway.server
      .to(roomId)
      .to(`user:${authorId}`)
      .emit('newMessage', message);

    return message;
  }

  async getDefaultAudience(userId: string): Promise<Record<string, unknown>[]> {
    const user = await this.usersRepository.findById(userId);
    if (!user?.defaultStatusAudience?.length) return [];

    const mutualContactIds =
      await this.usersRepository.findMutualContactIds(userId);
    const mutualSet = new Set(mutualContactIds.map((id) => id.toString()));
    const validIds = user.defaultStatusAudience
      .map((id) => id.toString())
      .filter((id) => mutualSet.has(id));
    if (!validIds.length) return [];

    const audienceUsers = await this.usersRepository.find({
      _id: { $in: validIds },
    });
    const visibility = await this.visibilityFor(userId, validIds);
    return audienceUsers.map((u) => {
      const id = u._id.toString();
      return {
        userId: id,
        name: u.name,
        phoneNumber: u.phoneNumber,
        avatarUrl:
          visibility.get(id)?.profilePhoto === false ? '' : (u.avatarUrl ?? ''),
      };
    });
  }

  /** Used by `GET /status/media/:statusId/:filename` (FR-007); 404 (not 403) on denial. */
  async getStatusForMediaAccess(
    statusId: string,
    userId: string,
  ): Promise<StatusDocument> {
    const status = await this.statusRepository.findActiveById(statusId);
    if (!status) throw new NotFoundException();
    if (!(await this.isPermittedToView(status, userId))) {
      throw new NotFoundException();
    }
    return status;
  }

  private async checkVisibilityOrThrow(
    statusId: string,
    userId: string,
  ): Promise<StatusDocument> {
    const status = await this.statusRepository.findActiveById(statusId);
    if (!status) throw new NotFoundException('Status not found');
    if (!(await this.isPermittedToView(status, userId))) {
      throw new ForbiddenException('Not permitted to view this status');
    }
    return status;
  }

  private async isPermittedToView(
    status: StatusDocument,
    userId: string,
  ): Promise<boolean> {
    const authorId = status.authorId.toString();
    if (authorId === userId) return true;

    let inAudience: boolean;
    if (status.privacy === StatusPrivacy.PRIVATE) {
      inAudience = (status.audience ?? []).some(
        (id) => id.toString() === userId,
      );
    } else {
      const mutualContactIds =
        await this.usersRepository.findMutualContactIds(authorId);
      inAudience = mutualContactIds.some((id) => id.toString() === userId);
    }
    if (!inAudience || !this.settingsReader) return inAudience;
    // The author's "status" privacy setting applies on top of the audience.
    return (await this.settingsReader.visibilityOf(userId, authorId)).status;
  }

  private async fanOutStatusReceived(status: StatusDocument): Promise<void> {
    let recipientIds: string[];
    if (status.privacy === StatusPrivacy.PRIVATE) {
      recipientIds = (status.audience ?? []).map((id) => id.toString());
    } else {
      // status.authorId may already be populated (a User document) at this
      // point, in which case .toString() would yield its inspect() output
      // rather than the hex id — extract the underlying _id in that case.
      const authorId = authorIdOf(status);
      const mutualContactIds =
        await this.usersRepository.findMutualContactIds(authorId);
      recipientIds = mutualContactIds.map((id) => id.toString());
    }

    // The author's "status" privacy setting applies on top of the audience.
    const visibility = this.settingsReader
      ? await this.settingsReader.visibilityToViewers(
          authorIdOf(status),
          recipientIds,
        )
      : new Map<string, ProfileVisibility>();

    for (const recipientId of recipientIds) {
      const v = visibility.get(recipientId);
      if (v && !v.status) continue;
      this.chatGateway.server
        .to(`user:${recipientId}`)
        .emit('statusReceived', this.toStatusJson(status, recipientId, v));
    }
  }

  private toStatusJson(
    status: StatusDocument,
    viewerId: string,
    visibility: ProfileVisibility = FULLY_VISIBLE,
  ): Record<string, unknown> {
    const author = refFields(status.authorId);
    const authorIdStr = authorIdOf(status);

    const isViewed = (status.views ?? []).some(
      (view) => refId(view.userId) === viewerId,
    );

    return {
      id: status._id.toString(),
      authorId: authorIdStr,
      authorName: author.name ?? '',
      authorAvatar: visibility.profilePhoto ? (author.avatarUrl ?? '') : '',
      clientStatusId: status.clientStatusId,
      contentType: status.contentType,
      textContent: status.textContent ?? null,
      mediaUrl: status.mediaUrl ?? null,
      caption: status.caption ?? null,
      backgroundColor: status.backgroundColor ?? null,
      fontStyle: status.fontStyle ?? null,
      musicTrackId: status.musicTrackId ?? null,
      privacy: status.privacy,
      createdAt: (status as StatusDocument & { createdAt?: Date }).createdAt,
      expiresAt: status.expiresAt,
      isViewed,
      isMine: authorIdStr === viewerId,
    };
  }
}

/**
 * The author's id as a hex string. `authorId` may be populated (a User
 * document), where `.toString()` would give its inspect() output instead.
 */
function authorIdOf(status: StatusDocument): string {
  return refId(status.authorId);
}

/**
 * A `ref: 'User'` field (status author, viewer): a bare ObjectId, or the
 * populated User document with the fields the populate selected.
 */
interface UserRefFields {
  _id?: { toString(): string };
  name?: string;
  avatarUrl?: string;
}

/** The populated fields of a user reference (empty when not populated). */
function refFields(ref: unknown): UserRefFields {
  return (ref ?? {}) as UserRefFields;
}

/** The hex id of a user reference, populated or not. */
function refId(ref: unknown): string {
  const id = refFields(ref)._id;
  return id ? id.toString() : String(ref);
}
