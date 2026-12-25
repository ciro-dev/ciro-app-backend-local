import { MapService } from './map.service';
import { UsersService } from '../users/users.service';
import { MapRepository } from './map.repository';
import { ChatGateway } from '../chat/chat.gateway';

describe('MapService (FR-010/014/015, FR-001b — SC-001/008)', () => {
  let mapService: MapService;
  let usersService: jest.Mocked<Partial<UsersService>>;
  let mapRepository: jest.Mocked<Partial<MapRepository>>;
  let chatGateway: jest.Mocked<Partial<ChatGateway>>;

  beforeEach(() => {
    usersService = {
      findLocationPeerIds: jest.fn().mockResolvedValue([]),
      findBlockedEitherWay: jest.fn().mockResolvedValue(new Set()),
      findManyByIds: jest.fn().mockResolvedValue([]),
      getNearbyUsers: jest.fn().mockResolvedValue([]),
      setGhostMode: jest.fn().mockResolvedValue(undefined),
      isGhostMode: jest.fn().mockResolvedValue(false),
      findById: jest.fn().mockResolvedValue(null),
    };
    mapRepository = {
      getSharedGroupIdsByMember: jest.fn().mockResolvedValue(new Map()),
      getActiveShowOnMapAuthorIds: jest.fn().mockResolvedValue([]),
      getGroupRoomsForUser: jest.fn().mockResolvedValue([]),
    };
    chatGateway = {
      cancelPendingLocationUpdates: jest.fn(),
      emitToUser: jest.fn(),
    };

    mapService = new MapService(
      usersService as UsersService,
      mapRepository as MapRepository,
      chatGateway as ChatGateway,
    );
  });

  describe('getVisibleUsers (SC-001/008)', () => {
    it('returns nothing for a non-contact (unauthorized) target', async () => {
      // No mutual contacts => no location peers.
      const result = await mapService.getVisibleUsers('viewer');
      expect(result).toEqual([]);
      expect(usersService.findManyByIds).not.toHaveBeenCalled();
    });

    it('excludes ghost-mode users, users with no location, and users who stopped sharing', async () => {
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'ghost-user',
        'no-location-user',
        'stopped-sharing-user',
        'visible-user',
      ]);
      (usersService.findManyByIds as jest.Mock).mockResolvedValue([
        {
          _id: 'ghost-user',
          isGhostMode: true,
          isSharingLocation: true,
          location: { coordinates: [1, 1] },
        },
        {
          _id: 'no-location-user',
          isGhostMode: false,
          isSharingLocation: true,
          location: undefined,
        },
        {
          _id: 'stopped-sharing-user',
          isGhostMode: false,
          isSharingLocation: false,
          location: { coordinates: [2, 2] },
        },
        {
          _id: 'visible-user',
          name: 'Visible',
          isGhostMode: false,
          isSharingLocation: true,
          isOnline: true,
          location: { coordinates: [31.2, 30.05] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        },
      ]);

      const result = await mapService.getVisibleUsers('viewer');

      expect(result).toHaveLength(1);
      expect(result[0]._id).toBe('visible-user');
    });
  });

  describe('getNearbyUsers (SC-001/006) — scoped to the location peers', () => {
    it("passes only the viewer's location peers through to the geospatial query", async () => {
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'contact-1',
      ]);

      await mapService.getNearbyUsers('viewer', 31.2, 30.05, 10);

      expect(usersService.getNearbyUsers).toHaveBeenCalledWith(
        'viewer',
        31.2,
        30.05,
        10,
        ['contact-1'],
      );
    });

    it('queries with an empty list when the viewer has no contacts (never returns strangers)', async () => {
      await mapService.getNearbyUsers('viewer', 31.2, 30.05, 10);

      expect(usersService.getNearbyUsers).toHaveBeenCalledWith(
        'viewer',
        31.2,
        30.05,
        10,
        [],
      );
    });
  });

  describe('getExploreUsers — coarse location for non-contacts (FR-001b)', () => {
    it('returns precise coordinates and the phone number of a location peer', async () => {
      (
        mapRepository.getActiveShowOnMapAuthorIds as jest.Mock
      ).mockResolvedValue(['author-1']);
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'author-1',
      ]);
      (usersService.findManyByIds as jest.Mock).mockResolvedValue([
        {
          _id: 'author-1',
          name: 'Author',
          phoneNumber: '+966500000001',
          isOnline: true,
          location: { coordinates: [31.219734, 30.062612] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        },
      ]);

      const result = await mapService.getExploreUsers('viewer');

      expect(result[0].isCoarse).toBeUndefined();
      expect(result[0].location.coordinates).toEqual([31.219734, 30.062612]);
      expect(result[0].phoneNumber).toBe('+966500000001');
    });

    it('gives a stranger coordinates of ~2 decimal places and no phone number', async () => {
      (
        mapRepository.getActiveShowOnMapAuthorIds as jest.Mock
      ).mockResolvedValue(['stranger-1']);
      (usersService.findManyByIds as jest.Mock).mockResolvedValue([
        {
          _id: 'stranger-1',
          name: 'Stranger',
          ciroId: 'stranger.1',
          phoneNumber: '+966500000002',
          isOnline: false,
          location: { coordinates: [31.219734, 30.062612] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        },
      ]);

      const result = await mapService.getExploreUsers('viewer');

      expect(result[0].isCoarse).toBe(true);
      expect(result[0].location.coordinates).toEqual([31.21, 30.06]);
      expect(result[0]).not.toHaveProperty('phoneNumber');
      expect(result[0].ciroId).toBe('stranger.1');
    });

    it('leaves out people in a block with the viewer and people in Ghost Mode', async () => {
      (
        mapRepository.getActiveShowOnMapAuthorIds as jest.Mock
      ).mockResolvedValue(['blocked-1', 'ghost-1', 'open-1']);
      (usersService.findBlockedEitherWay as jest.Mock).mockResolvedValue(
        new Set(['blocked-1']),
      );
      (usersService.findManyByIds as jest.Mock).mockImplementation(
        (ids: string[]) =>
          Promise.resolve(
            ids.map((_id) => ({
              _id,
              isGhostMode: _id === 'ghost-1',
              location: { coordinates: [31.2, 30.05] },
              locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
            })),
          ),
      );

      const result = await mapService.getExploreUsers('viewer');

      expect(result.map((u) => u._id)).toEqual(['open-1']);
    });
  });

  describe('setGhostMode (FR-011/012)', () => {
    it('emits locationHidden to every location peer', async () => {
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'peer-1',
        'peer-2',
      ]);

      await mapService.setGhostMode('user-1', true);

      expect(usersService.setGhostMode).toHaveBeenCalledWith('user-1', true);
      for (const peer of ['peer-1', 'peer-2']) {
        expect(chatGateway.emitToUser).toHaveBeenCalledWith(
          peer,
          'locationHidden',
          { userId: 'user-1' },
        );
      }
    });

    it('cancels any not-yet-flushed batch entry when enabling Ghost Mode', async () => {
      await mapService.setGhostMode('user-1', true);

      expect(chatGateway.cancelPendingLocationUpdates).toHaveBeenCalledWith(
        'user-1',
      );
    });

    it('re-broadcasts the last known location when disabling Ghost Mode', async () => {
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'peer-1',
      ]);
      (usersService.findById as jest.Mock).mockResolvedValue({
        location: { coordinates: [31.2, 30.05] },
        locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        isOnline: true,
      });

      await mapService.setGhostMode('user-1', false);

      expect(chatGateway.emitToUser).toHaveBeenCalledWith(
        'peer-1',
        'locationUpdate',
        { updates: [expect.objectContaining({ userId: 'user-1' })] },
      );
    });
  });

  describe('privacy settings (profile photo, last seen, status)', () => {
    const hidden = {
      profilePhoto: false,
      about: false,
      lastSeen: false,
      status: false,
    };
    const visible = {
      profilePhoto: true,
      about: true,
      lastSeen: true,
      status: true,
    };
    let reader: {
      visibilityFor: jest.Mock;
      audienceOf: jest.Mock;
      audiencesOf: jest.Mock;
    };

    beforeEach(() => {
      reader = {
        visibilityFor: jest.fn(),
        audienceOf: jest.fn().mockResolvedValue('everyone'),
        audiencesOf: jest.fn().mockResolvedValue(new Map()),
      };
      mapService = new MapService(
        usersService as UsersService,
        mapRepository as MapRepository,
        chatGateway as ChatGateway,
        reader as never,
      );
    });

    it('hides the avatar, online state and status ring the owner hides', async () => {
      (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
        'private-user',
      ]);
      (
        mapRepository.getActiveShowOnMapAuthorIds as jest.Mock
      ).mockResolvedValue(['private-user']);
      (usersService.findManyByIds as jest.Mock).mockResolvedValue([
        {
          _id: 'private-user',
          avatarUrl: '/uploads/avatars/a.jpg',
          isGhostMode: false,
          isSharingLocation: true,
          isOnline: true,
          location: { coordinates: [31.2, 30.05] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        },
      ]);
      reader.visibilityFor.mockResolvedValue(
        new Map([['private-user', hidden]]),
      );

      const [user] = await mapService.getVisibleUsers('viewer');

      expect(reader.visibilityFor).toHaveBeenCalledWith('viewer', [
        'private-user',
      ]);
      expect(user.avatarUrl).toBe('');
      expect(user.isOnline).toBe(false);
      expect(user.hasActiveStatus).toBeUndefined();
    });

    it('leaves Explore without an author whose "status" setting is nobody, keeps "contacts"', async () => {
      const ids = ['nobody-author', 'contacts-author', 'open-author'];
      (
        mapRepository.getActiveShowOnMapAuthorIds as jest.Mock
      ).mockResolvedValue(ids);
      (usersService.findManyByIds as jest.Mock).mockResolvedValue(
        ids.map((_id) => ({
          _id,
          avatarUrl: 'a.jpg',
          location: { coordinates: [31.2, 30.05] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
        })),
      );
      reader.audiencesOf.mockResolvedValue(
        new Map([
          ['nobody-author', 'nobody'],
          ['contacts-author', 'contacts'],
          ['open-author', 'everyone'],
        ]),
      );
      reader.visibilityFor.mockResolvedValue(
        new Map([
          ['nobody-author', hidden],
          ['contacts-author', hidden],
          ['open-author', visible],
        ]),
      );

      const result = await mapService.getExploreUsers('viewer');

      expect(reader.audiencesOf).toHaveBeenCalledWith(ids, 'status');
      expect(result.map((u) => u._id)).toEqual([
        'contacts-author',
        'open-author',
      ]);
      // Still on Explore, but the photo stays hidden; the pin keeps its ring.
      expect(result[0]).toMatchObject({ avatarUrl: '', hasActiveStatus: true });
    });

    it.each([
      ['contacts', true],
      ['nobody', false],
    ])(
      'sends the online state on the ghost-mode re-broadcast when last seen is for %s: %s',
      async (audience, isOnline) => {
        (usersService.findLocationPeerIds as jest.Mock).mockResolvedValue([
          'peer-1',
        ]);
        (usersService.findById as jest.Mock).mockResolvedValue({
          location: { coordinates: [31.2, 30.05] },
          locationUpdatedAt: new Date('2026-06-21T00:00:00.000Z'),
          isOnline: true,
        });
        reader.audienceOf.mockResolvedValue(audience);

        await mapService.setGhostMode('user-1', false);

        expect(reader.audienceOf).toHaveBeenCalledWith('user-1', 'lastSeen');
        expect(chatGateway.emitToUser).toHaveBeenCalledWith(
          'peer-1',
          'locationUpdate',
          { updates: [expect.objectContaining({ isOnline })] },
        );
      },
    );
  });
});
