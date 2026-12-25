import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { StatusService } from './status.service';
import { StatusRepository } from './status.repository';
import { UsersRepository } from '../users/users.repository';
import { ChatService } from '../chat/chat.service';
import { ChatGateway } from '../chat/chat.gateway';
import { PushService } from '../notifications/push.service';
import { StatusContentType, StatusPrivacy } from './schemas/status.schema';

describe('StatusService', () => {
  let service: StatusService;
  let statusRepository: jest.Mocked<Partial<StatusRepository>>;
  let usersRepository: jest.Mocked<Partial<UsersRepository>>;
  let chatService: jest.Mocked<Partial<ChatService>>;
  let chatGateway: {
    server: { to: jest.Mock; except: jest.Mock; emit: jest.Mock };
  };

  const authorId = new Types.ObjectId();
  const otherUserId = new Types.ObjectId();

  const buildStatusDoc = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    authorId: { _id: authorId, name: 'Author', avatarUrl: 'author.png' },
    clientStatusId: 'client-1',
    contentType: StatusContentType.TEXT,
    textContent: 'hello',
    privacy: StatusPrivacy.PUBLIC,
    audience: [],
    views: [],
    reactions: [],
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    populate: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  });

  beforeEach(async () => {
    statusRepository = {
      findByClientStatusId: jest.fn(),
      create: jest.fn(),
      findFeedForUser: jest.fn(),
      findActiveById: jest.fn(),
      findViewersByStatusId: jest.fn(),
      upsertView: jest.fn(),
      upsertReaction: jest.fn(),
      isAudienceSubsetOfMutualContacts: jest.fn(),
    };
    usersRepository = {
      findMutualContactIds: jest.fn().mockResolvedValue([]),
      findBlockedEitherWay: jest.fn().mockResolvedValue(new Set()),
      updateOne: jest.fn(),
      findById: jest.fn(),
      find: jest.fn(),
    };
    chatService = {
      resolvePrivateRoom: jest.fn(),
      saveMessage: jest.fn(),
    };
    chatGateway = {
      server: {
        to: jest.fn().mockReturnThis(),
        except: jest.fn().mockReturnThis(),
        emit: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StatusService,
        { provide: StatusRepository, useValue: statusRepository },
        { provide: UsersRepository, useValue: usersRepository },
        { provide: ChatService, useValue: chatService },
        { provide: ChatGateway, useValue: chatGateway },
        {
          provide: PushService,
          useValue: {
            notifyStatusReaction: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<StatusService>(StatusService);
  });

  describe('createStatus', () => {
    it('replays an existing status idempotently when clientStatusId already exists', async () => {
      const existing = buildStatusDoc();
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        existing,
      );

      const result = await service.createStatus(authorId.toString(), {
        clientStatusId: 'client-1',
        contentType: StatusContentType.TEXT,
        textContent: 'hello',
        privacy: StatusPrivacy.PUBLIC,
      } as any);

      expect(result.isNew).toBe(false);
      expect(result.status.id).toBe(existing._id.toString());
      expect(statusRepository.create).not.toHaveBeenCalled();
    });

    it('refuses a clientStatusId of another person, without showing their status', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        buildStatusDoc({ authorId: otherUserId }),
      );

      await expect(
        service.createStatus(authorId.toString(), {
          clientStatusId: 'client-1',
          contentType: StatusContentType.TEXT,
          textContent: 'hello',
          privacy: StatusPrivacy.PUBLIC,
        } as any),
      ).rejects.toThrow(ConflictException);
      expect(statusRepository.create).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when a text status has no textContent', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );

      await expect(
        service.createStatus(authorId.toString(), {
          clientStatusId: 'client-2',
          contentType: StatusContentType.TEXT,
          privacy: StatusPrivacy.PUBLIC,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when a media status has no file', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );

      await expect(
        service.createStatus(authorId.toString(), {
          clientStatusId: 'client-3',
          contentType: StatusContentType.IMAGE,
          privacy: StatusPrivacy.PUBLIC,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when a private status has no audience', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );

      await expect(
        service.createStatus(authorId.toString(), {
          clientStatusId: 'client-4',
          contentType: StatusContentType.TEXT,
          textContent: 'hello',
          privacy: StatusPrivacy.PRIVATE,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when audience is not a subset of mutual contacts', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([]);
      (
        statusRepository.isAudienceSubsetOfMutualContacts as jest.Mock
      ).mockReturnValue(false);

      await expect(
        service.createStatus(authorId.toString(), {
          clientStatusId: 'client-5',
          contentType: StatusContentType.TEXT,
          textContent: 'hello',
          privacy: StatusPrivacy.PRIVATE,
          audience: [otherUserId.toString()],
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates a public status and fans out statusReceived to mutual contacts', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );
      const created = buildStatusDoc({ clientStatusId: 'client-6' });
      (statusRepository.create as jest.Mock).mockResolvedValue(created);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);

      const result = await service.createStatus(authorId.toString(), {
        clientStatusId: 'client-6',
        contentType: StatusContentType.TEXT,
        textContent: 'hello',
        privacy: StatusPrivacy.PUBLIC,
      } as any);

      expect(result.isNew).toBe(true);
      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${otherUserId.toString()}`,
      );
      expect(chatGateway.server.emit).toHaveBeenCalledWith(
        'statusReceived',
        expect.any(Object),
      );
    });

    it('persists defaultStatusAudience and fans out to the audience for private statuses', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);
      (
        statusRepository.isAudienceSubsetOfMutualContacts as jest.Mock
      ).mockReturnValue(true);
      const created = buildStatusDoc({
        clientStatusId: 'client-7',
        privacy: StatusPrivacy.PRIVATE,
        audience: [otherUserId],
      });
      (statusRepository.create as jest.Mock).mockResolvedValue(created);

      const result = await service.createStatus(authorId.toString(), {
        clientStatusId: 'client-7',
        contentType: StatusContentType.TEXT,
        textContent: 'hello',
        privacy: StatusPrivacy.PRIVATE,
        audience: [otherUserId.toString()],
      } as any);

      expect(result.isNew).toBe(true);
      expect(usersRepository.updateOne).toHaveBeenCalledWith(
        { _id: authorId.toString() },
        { $set: { defaultStatusAudience: [otherUserId] } },
      );
      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${otherUserId.toString()}`,
      );
    });
  });

  describe('getFeed', () => {
    it('maps the feed statuses to JSON', async () => {
      const docs = [
        buildStatusDoc(),
        buildStatusDoc({ clientStatusId: 'client-2' }),
      ];
      (statusRepository.findFeedForUser as jest.Mock).mockResolvedValue(docs);

      const result = await service.getFeed(authorId.toString());

      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({ clientStatusId: 'client-1' });
      expect(result[1]).toMatchObject({ clientStatusId: 'client-2' });
    });
  });

  describe('getViewers', () => {
    it('throws NotFoundException when the status does not exist or has expired', async () => {
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getViewers('status-1', authorId.toString()),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when the requester is not the author', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await expect(
        service.getViewers('status-1', otherUserId.toString()),
      ).rejects.toThrow(ForbiddenException);
    });

    it('returns the mapped viewers for the author', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      const viewedAt = new Date();
      (statusRepository.findViewersByStatusId as jest.Mock).mockResolvedValue({
        views: [
          {
            userId: {
              _id: otherUserId,
              name: 'Viewer',
              avatarUrl: 'viewer.png',
            },
            viewedAt,
          },
        ],
      });

      const result = await service.getViewers('status-1', authorId.toString());

      expect(result).toEqual([
        {
          userId: otherUserId.toString(),
          name: 'Viewer',
          avatarUrl: 'viewer.png',
          viewedAt,
        },
      ]);
    });
  });

  describe('recordView', () => {
    it('does nothing when the status does not exist', async () => {
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(null);

      await service.recordView('status-1', otherUserId.toString());

      expect(statusRepository.upsertView).not.toHaveBeenCalled();
    });

    it('does nothing when the author views their own status', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await service.recordView('status-1', authorId.toString());

      expect(statusRepository.upsertView).not.toHaveBeenCalled();
    });

    it('emits statusViewerAdded on the first view', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      (statusRepository.upsertView as jest.Mock).mockResolvedValue(status);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        name: 'Viewer',
        avatarUrl: 'viewer.png',
      });

      await service.recordView('status-1', otherUserId.toString());

      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${authorId.toString()}`,
      );
      expect(chatGateway.server.emit).toHaveBeenCalledWith(
        'statusViewerAdded',
        expect.objectContaining({
          statusId: 'status-1',
          viewer: expect.objectContaining({
            userId: otherUserId.toString(),
          }) as object,
        }),
      );
    });

    it('does not emit when the user has already viewed (first viewedAt wins)', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      (statusRepository.upsertView as jest.Mock).mockResolvedValue(null);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);

      await service.recordView('status-1', otherUserId.toString());

      expect(statusRepository.upsertView).toHaveBeenCalled();
      expect(chatGateway.server.emit).not.toHaveBeenCalled();
    });

    it('does not record a view by someone who may not see the status', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([]);

      await service.recordView('status-1', otherUserId.toString());

      expect(statusRepository.upsertView).not.toHaveBeenCalled();
    });
  });

  describe('react', () => {
    it('throws NotFoundException when the status does not exist', async () => {
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(null);

      await expect(
        service.react('status-1', otherUserId.toString(), { reaction: '❤️' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when the user is not permitted to view the status', async () => {
      const status = buildStatusDoc({
        authorId,
        privacy: StatusPrivacy.PRIVATE,
        audience: [],
      });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await expect(
        service.react('status-1', otherUserId.toString(), { reaction: '❤️' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('emits statusReacted to the author when someone else reacts', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        name: 'Reactor',
        avatarUrl: 'reactor.png',
      });

      const result = await service.react('status-1', otherUserId.toString(), {
        reaction: '❤️',
      });

      expect(result).toEqual({ statusId: 'status-1', reaction: '❤️' });
      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${authorId.toString()}`,
      );
      expect(chatGateway.server.emit).toHaveBeenCalledWith(
        'statusReacted',
        expect.objectContaining({ statusId: 'status-1', reaction: '❤️' }),
      );
    });

    it('does not emit when the author reacts to their own status', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await service.react('status-1', authorId.toString(), { reaction: '❤️' });

      expect(chatGateway.server.emit).not.toHaveBeenCalled();
    });
  });

  describe('reply', () => {
    it('saves the message with a statusRef and emits newMessage', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);
      (chatService.resolvePrivateRoom as jest.Mock).mockResolvedValue({
        roomId: 'room-1',
      });
      const message = { _id: 'msg-1', content: 'hi' };
      (chatService.saveMessage as jest.Mock).mockResolvedValue({ message });

      const result = await service.reply('status-1', otherUserId.toString(), {
        message: 'hi',
      });

      expect(chatService.resolvePrivateRoom).toHaveBeenCalledWith(
        otherUserId.toString(),
        authorId.toString(),
      );
      expect(chatService.saveMessage).toHaveBeenCalledWith(
        otherUserId.toString(),
        expect.objectContaining({ chatRoomId: 'room-1', content: 'hi' }),
        expect.objectContaining({
          statusRef: expect.objectContaining({
            statusId: status._id,
          }) as object,
        }),
      );
      expect(chatGateway.server.to).toHaveBeenCalledWith('room-1');
      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${authorId.toString()}`,
      );
      expect(chatGateway.server.emit).toHaveBeenCalledWith(
        'newMessage',
        message,
      );
      expect(result).toBe(message);
    });

    it('throws ForbiddenException when the user is not permitted to view the status', async () => {
      const status = buildStatusDoc({
        authorId,
        privacy: StatusPrivacy.PRIVATE,
        audience: [],
      });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await expect(
        service.reply('status-1', otherUserId.toString(), { message: 'hi' }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('getDefaultAudience', () => {
    it('returns an empty array when the user has no defaultStatusAudience', async () => {
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        defaultStatusAudience: [],
      });

      const result = await service.getDefaultAudience(authorId.toString());

      expect(result).toEqual([]);
    });

    it('returns only mutually-contacted members of defaultStatusAudience', async () => {
      const inMutual = new Types.ObjectId();
      const notInMutual = new Types.ObjectId();
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        defaultStatusAudience: [inMutual, notInMutual],
      });
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        inMutual,
      ]);
      (usersRepository.find as jest.Mock).mockResolvedValue([
        {
          _id: inMutual,
          name: 'Alice',
          phoneNumber: '+1',
          avatarUrl: 'alice.png',
        },
      ]);

      const result = await service.getDefaultAudience(authorId.toString());

      expect(usersRepository.find).toHaveBeenCalledWith({
        _id: { $in: [inMutual.toString()] },
      });
      expect(result).toEqual([
        {
          userId: inMutual.toString(),
          name: 'Alice',
          phoneNumber: '+1',
          avatarUrl: 'alice.png',
        },
      ]);
    });
  });

  describe('getStatusForMediaAccess', () => {
    it('throws NotFoundException when the status does not exist', async () => {
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getStatusForMediaAccess('status-1', otherUserId.toString()),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException (not Forbidden) when the user is not permitted', async () => {
      const status = buildStatusDoc({
        authorId,
        privacy: StatusPrivacy.PRIVATE,
        audience: [],
      });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      await expect(
        service.getStatusForMediaAccess('status-1', otherUserId.toString()),
      ).rejects.toThrow(NotFoundException);
    });

    it('returns the status when the requester is permitted to view it', async () => {
      const status = buildStatusDoc({ authorId });
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(status);

      const result = await service.getStatusForMediaAccess(
        'status-1',
        authorId.toString(),
      );

      expect(result).toBe(status);
    });
  });

  describe("the author's privacy settings (status, profile photo)", () => {
    const visible = {
      profilePhoto: true,
      about: true,
      lastSeen: true,
      status: true,
    };
    const statusHidden = { ...visible, status: false };
    const photoHidden = { ...visible, profilePhoto: false };
    let reader: {
      visibilityFor: jest.Mock;
      visibilityOf: jest.Mock;
      visibilityToViewers: jest.Mock;
      publicVisibilityFor: jest.Mock;
      audienceOf: jest.Mock;
    };
    let gated: StatusService;

    beforeEach(() => {
      reader = {
        visibilityFor: jest.fn(),
        visibilityOf: jest.fn().mockResolvedValue(visible),
        visibilityToViewers: jest.fn(),
        publicVisibilityFor: jest.fn(),
        audienceOf: jest.fn().mockResolvedValue('contacts'),
      };
      gated = new StatusService(
        statusRepository as unknown as StatusRepository,
        usersRepository as unknown as UsersRepository,
        chatService as unknown as ChatService,
        chatGateway as unknown as ChatGateway,
        { notifyStatusReaction: jest.fn() } as unknown as PushService,
        reader as never,
      );
    });

    it('drops statuses the author hides from the viewer and masks avatars', async () => {
      const hiddenAuthor = new Types.ObjectId();
      const photoless = new Types.ObjectId();
      (statusRepository.findFeedForUser as jest.Mock).mockResolvedValue([
        buildStatusDoc({
          authorId: { _id: hiddenAuthor, name: 'H', avatarUrl: 'h.png' },
        }),
        buildStatusDoc({
          authorId: { _id: photoless, name: 'P', avatarUrl: 'p.png' },
        }),
      ]);
      reader.visibilityFor.mockResolvedValue(
        new Map([
          [hiddenAuthor.toString(), statusHidden],
          [photoless.toString(), photoHidden],
        ]),
      );

      const feed = await gated.getFeed(otherUserId.toString());

      expect(feed).toHaveLength(1);
      expect(feed[0]).toMatchObject({
        authorId: photoless.toString(),
        authorName: 'P',
        authorAvatar: '',
      });
    });

    it('refuses a reply to a status hidden by the "status" setting', async () => {
      (statusRepository.findActiveById as jest.Mock).mockResolvedValue(
        buildStatusDoc({ authorId }),
      );
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        otherUserId,
      ]);
      reader.visibilityOf.mockResolvedValue(statusHidden);

      await expect(
        gated.reply('status-1', otherUserId.toString(), { message: 'hi' }),
      ).rejects.toThrow(ForbiddenException);
      expect(reader.visibilityOf).toHaveBeenCalledWith(
        otherUserId.toString(),
        authorId.toString(),
      );
    });

    describe('Explore broadcast of a "Show on Map" status', () => {
      const postOnMap = async (author: Record<string, unknown> = {}) => {
        (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
          null,
        );
        (statusRepository.create as jest.Mock).mockResolvedValue(
          buildStatusDoc({ authorId, privacy: StatusPrivacy.SHOW_ON_MAP }),
        );
        (usersRepository.findById as jest.Mock).mockResolvedValue({
          name: 'Author',
          phoneNumber: '+966500000001',
          avatarUrl: 'author.png',
          isOnline: true,
          location: { coordinates: [31.2, 30.05] },
          ...author,
        });
        reader.visibilityToViewers.mockResolvedValue(new Map());
        // The default privacy, as everyone (not a contact) sees it.
        reader.publicVisibilityFor.mockResolvedValue(
          new Map([
            [
              authorId.toString(),
              { ...statusHidden, about: false, lastSeen: false },
            ],
          ]),
        );
        await gated.createStatus(authorId.toString(), {
          clientStatusId: 'client-map',
          contentType: StatusContentType.TEXT,
          textContent: 'here',
          privacy: StatusPrivacy.SHOW_ON_MAP,
        } as any);
      };

      it('is skipped when the "status" setting is nobody', async () => {
        reader.audienceOf.mockResolvedValue('nobody');
        await postOnMap();
        expect(chatGateway.server.emit).not.toHaveBeenCalledWith(
          'exploreStatusAdded',
          expect.anything(),
        );
      });

      it('is skipped in Ghost Mode', async () => {
        await postOnMap({ isGhostMode: true });
        expect(chatGateway.server.emit).not.toHaveBeenCalledWith(
          'exploreStatusAdded',
          expect.anything(),
        );
      });

      it('does not reach people in a block with the author', async () => {
        (usersRepository.findBlockedEitherWay as jest.Mock).mockResolvedValue(
          new Set(['blocked-1']),
        );
        await postOnMap();
        expect(chatGateway.server.except).toHaveBeenCalledWith([
          'user:blocked-1',
        ]);
      });

      it('carries only what the author shows to everyone', async () => {
        await postOnMap();
        expect(reader.audienceOf).toHaveBeenCalledWith(
          authorId.toString(),
          'status',
        );
        expect(chatGateway.server.emit).toHaveBeenCalledWith(
          'exploreStatusAdded',
          expect.objectContaining({
            avatarUrl: 'author.png',
            isOnline: false,
            hasActiveStatus: true,
          }),
        );
        expect(chatGateway.server.emit).not.toHaveBeenCalledWith(
          'exploreStatusAdded',
          expect.objectContaining({ phoneNumber: expect.anything() }),
        );
      });
    });

    it('skips fan-out to people the "status" setting hides it from', async () => {
      (statusRepository.findByClientStatusId as jest.Mock).mockResolvedValue(
        null,
      );
      const allowed = new Types.ObjectId();
      const blockedOut = new Types.ObjectId();
      (usersRepository.findMutualContactIds as jest.Mock).mockResolvedValue([
        allowed,
        blockedOut,
      ]);
      (statusRepository.create as jest.Mock).mockResolvedValue(
        buildStatusDoc({ authorId }),
      );
      reader.visibilityToViewers.mockResolvedValue(
        new Map([
          [allowed.toString(), visible],
          [blockedOut.toString(), statusHidden],
        ]),
      );

      await gated.createStatus(authorId.toString(), {
        clientStatusId: 'client-fan',
        contentType: StatusContentType.TEXT,
        textContent: 'hi',
        privacy: StatusPrivacy.PUBLIC,
      } as any);

      expect(chatGateway.server.to).toHaveBeenCalledWith(
        `user:${allowed.toString()}`,
      );
      expect(chatGateway.server.to).not.toHaveBeenCalledWith(
        `user:${blockedOut.toString()}`,
      );
    });
  });
});
