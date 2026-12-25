import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Types, type ClientSession } from 'mongoose';
import { UsersService, profileCompletionPercentage } from './users.service';
import { PhoneLookupLimit } from './phone-lookup-limit.service';
import { UsersRepository } from './users.repository';
import {
  PrivacyAudience,
  UserLanguage,
  type UserDocument,
} from './schemas/user.schema';
import { removeAvatarFile } from './avatar-storage';
import { UserSettingsReader } from './settings/user-settings.reader';
import { profileCodeFor, profileLinkFor } from '../app-links/app-links.util';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';

// Keep tests off the disk: only the file delete is replaced.
jest.mock('./avatar-storage', () => ({
  ...jest.requireActual<typeof import('./avatar-storage')>('./avatar-storage'),
  removeAvatarFile: jest.fn().mockResolvedValue(undefined),
}));

/** The `subscription` of a user with no translation balance. */
const NO_BALANCE = {
  tier: 'FREE',
  status: 'ACTIVE',
  translationSecondsBalance: 0,
};

describe('UsersService', () => {
  let service: UsersService;
  let usersRepository: jest.Mocked<Partial<UsersRepository>>;
  let subscriptions: { getBalance: jest.Mock; grant: jest.Mock };
  let phoneLookups: { count: jest.Mock };

  beforeEach(async () => {
    usersRepository = {
      findByPhoneNumber: jest.fn().mockResolvedValue(null),
      createWith: jest.fn(),
      updateOne: jest.fn(),
      findByPhoneNumbers: jest.fn(),
      findById: jest.fn(),
      findProfileById: jest.fn(),
      updateProfile: jest.fn(),
      findByCiroId: jest.fn(),
      changeCiroId: jest.fn(),
      replaceAvatarUrl: jest.fn(),
      findSettings: jest.fn(),
      updateSettings: jest.fn(),
      updatePhoneNumber: jest.fn(),
      findManyByIds: jest.fn(),
      getNearbyUsers: jest.fn(),
      findSyncedContacts: jest.fn().mockResolvedValue([]),
    };
    phoneLookups = { count: jest.fn().mockResolvedValue(undefined) };
    subscriptions = {
      grant: jest.fn().mockResolvedValue({ balanceUnits: 3600 }),
      getBalance: jest.fn().mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 0,
        status: 'active',
      }),
    };
    (removeAvatarFile as jest.Mock).mockClear();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: UsersRepository, useValue: usersRepository },
        { provide: SubscriptionsService, useValue: subscriptions },
        { provide: PhoneLookupLimit, useValue: phoneLookups },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  describe('create', () => {
    const account = { phoneNumber: '+966500000001', name: 'Sara' };
    const user = { _id: new Types.ObjectId(), ...account };
    const session = {} as ClientSession;

    beforeEach(() => {
      jest
        .mocked(usersRepository.createWith!)
        .mockImplementation(async (_data, andThen) => {
          await andThen(user as unknown as UserDocument, session);
          return user as unknown as UserDocument;
        });
    });

    it('gives a new account 60 minutes of translation, in its transaction', async () => {
      await expect(service.create(account)).resolves.toBe(user);
      expect(usersRepository.createWith).toHaveBeenCalledWith(
        {
          ...account,
          ciroId: expect.stringMatching(/^sara_[a-z0-9]{5}$/) as string,
        },
        expect.any(Function),
      );
      expect(subscriptions.grant.mock.calls).toEqual([
        [
          {
            userId: user._id,
            service: 'translation',
            units: 3600,
            reason: 'welcome',
            idempotencyKey: `welcome:${user._id.toString()}`,
          },
          session,
        ],
      ]);
    });

    it('generates another ciroId when the first one is taken', async () => {
      const findByCiroId = jest.mocked(usersRepository.findByCiroId!);
      findByCiroId.mockResolvedValueOnce({
        _id: new Types.ObjectId(),
      } as never);

      await service.create(account);

      const tried = findByCiroId.mock.calls.map(([ciroId]) => ciroId);
      expect(tried).toHaveLength(2);
      expect(usersRepository.createWith).toHaveBeenCalledWith(
        { ...account, ciroId: tried[1] },
        expect.any(Function),
      );
    });

    it('creates no account when the minutes cannot be given', async () => {
      subscriptions.grant.mockRejectedValue(new Error('MongoDB is down'));
      await expect(service.create(account)).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('gives nothing to a number that has an account', async () => {
      jest
        .mocked(usersRepository.findByPhoneNumber!)
        .mockResolvedValue(user as unknown as UserDocument);
      await expect(service.create(account)).rejects.toThrow(ConflictException);
      expect(usersRepository.createWith).not.toHaveBeenCalled();
    });
  });

  describe('syncContacts', () => {
    it('persists the synced phone numbers and returns the matching registered users', async () => {
      const userId = new Types.ObjectId().toString();
      const phoneNumbers = ['+1111111111', '+2222222222'];
      const matched = [
        {
          _id: new Types.ObjectId(),
          phoneNumber: '+1111111111',
          name: 'Alice',
        },
      ];
      (usersRepository.findByPhoneNumbers as jest.Mock).mockResolvedValue(
        matched,
      );

      const result = await service.syncContacts(userId, phoneNumbers);

      expect(usersRepository.updateOne).toHaveBeenCalledWith(
        { _id: userId },
        { $set: { syncedContacts: phoneNumbers } },
      );
      expect(usersRepository.findByPhoneNumbers).toHaveBeenCalledWith(
        phoneNumbers,
      );
      expect(result).toBe(matched);
    });

    it('counts only the numbers that were not in the last sync', async () => {
      (usersRepository.findSyncedContacts as jest.Mock).mockResolvedValue([
        '+1111111111',
      ]);
      phoneLookups.count.mockRejectedValue(new Error('too many'));

      await expect(
        service.syncContacts('u1', ['+1111111111', '+2222222222']),
      ).rejects.toThrow('too many');

      expect(phoneLookups.count).toHaveBeenCalledWith('u1', 1);
      expect(usersRepository.updateOne).not.toHaveBeenCalled();
      expect(usersRepository.findByPhoneNumbers).not.toHaveBeenCalled();
    });
  });

  describe('getMe', () => {
    it('returns the caller profile from the repository', async () => {
      const userId = new Types.ObjectId().toString();
      const profile = { _id: new Types.ObjectId(userId), name: 'Alice' };
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue(profile);

      await expect(service.getMe(userId)).resolves.toEqual({
        ...profile,
        completionPercentage: 25,
        subscription: NO_BALANCE,
      });
      expect(usersRepository.findProfileById).toHaveBeenCalledWith(userId);
    });

    it('fills subscription from the translation balance, in the shape it had on User', async () => {
      const userId = new Types.ObjectId().toString();
      const profile = { _id: new Types.ObjectId(userId), name: 'Alice' };
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue(profile);
      subscriptions.getBalance.mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 125,
        status: 'active',
      });

      const me = await service.getMe(userId);

      expect(subscriptions.getBalance).toHaveBeenCalledWith(
        profile._id,
        'translation',
      );
      expect(me.subscription).toEqual({
        tier: 'FREE',
        status: 'ACTIVE',
        translationSecondsBalance: 125,
      });
    });

    it('shows expiresAt only for a plan that ends', async () => {
      const userId = new Types.ObjectId().toString();
      const expiresAt = new Date('2027-01-01T00:00:00.000Z');
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        _id: new Types.ObjectId(userId),
      });
      subscriptions.getBalance.mockResolvedValue({
        service: 'translation',
        unit: 'second',
        balanceUnits: 60,
        status: 'expired',
        expiresAt,
      });

      expect((await service.getMe(userId)).subscription).toEqual({
        tier: 'FREE',
        status: 'EXPIRED',
        translationSecondsBalance: 60,
        expiresAt,
      });
    });

    it('adds the QR code link only when the user has a ciroId', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.findProfileById as jest.Mock)
        .mockResolvedValueOnce({ _id: userId, ciroId: 'alice' })
        .mockResolvedValueOnce({ _id: userId });

      expect(await service.getMe(userId)).toHaveProperty(
        'profileLink',
        profileLinkFor(userId, 'alice'),
      );
      expect(await service.getMe(userId)).not.toHaveProperty('profileLink');
    });

    it('throws NotFoundException when the user no longer exists', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getMe(new Types.ObjectId().toString()),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('updateMe', () => {
    it('sets only the sent fields, normalized, and returns the updated profile', async () => {
      const userId = new Types.ObjectId().toString();
      const updated = { _id: new Types.ObjectId(userId), name: 'Alice' };
      (usersRepository.updateProfile as jest.Mock).mockResolvedValue(updated);

      const result = await service.updateMe(userId, {
        name: '  Alice  ',
        email: ' Alice@Example.com ',
      });

      expect(usersRepository.updateProfile).toHaveBeenCalledWith(userId, {
        name: 'Alice',
        email: 'alice@example.com',
      });
      expect(result).toEqual({
        ...updated,
        completionPercentage: 25,
        subscription: NO_BALANCE,
      });
    });

    it('passes a language through unchanged', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.updateProfile as jest.Mock).mockResolvedValue({});

      await service.updateMe(userId, { language: UserLanguage.AR });

      expect(usersRepository.updateProfile).toHaveBeenCalledWith(userId, {
        language: 'ar',
      });
    });

    it('allows clearing avatarUrl and bio with empty strings', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.updateProfile as jest.Mock).mockResolvedValue({});

      await service.updateMe(userId, { avatarUrl: '', bio: '' });

      expect(usersRepository.updateProfile).toHaveBeenCalledWith(userId, {
        avatarUrl: '',
        bio: '',
      });
    });

    it.each([
      // A later upload would delete it.
      ["another user's uploaded avatar", '/uploads/avatars/theirs.jpg'],
      // It would see who opens the picture.
      ['a picture on another website', 'https://evil.example.test/me.jpg'],
    ])('rejects %s', async (_name, avatarUrl) => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        avatarUrl: '/uploads/avatars/mine.jpg',
      });

      await expect(
        service.updateMe(new Types.ObjectId().toString(), { avatarUrl }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(usersRepository.updateProfile).not.toHaveBeenCalled();
    });

    it('accepts the current uploaded avatar sent back unchanged', async () => {
      const userId = new Types.ObjectId().toString();
      const avatarUrl = '/uploads/avatars/mine.jpg';
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        avatarUrl,
      });
      (usersRepository.updateProfile as jest.Mock).mockResolvedValue({});

      await service.updateMe(userId, { avatarUrl });

      expect(usersRepository.updateProfile).toHaveBeenCalledWith(userId, {
        avatarUrl,
      });
    });

    it('returns the current profile without writing when the body is empty', async () => {
      const userId = new Types.ObjectId().toString();
      const profile = { _id: new Types.ObjectId(userId) };
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue(profile);

      await expect(service.updateMe(userId, {})).resolves.toEqual({
        ...profile,
        completionPercentage: 0,
        subscription: NO_BALANCE,
      });
      expect(usersRepository.updateProfile).not.toHaveBeenCalled();
    });

    it('rejects a name that is only whitespace', async () => {
      await expect(
        service.updateMe(new Types.ObjectId().toString(), { name: '   ' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(usersRepository.updateProfile).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the user no longer exists', async () => {
      (usersRepository.updateProfile as jest.Mock).mockResolvedValue(null);

      await expect(
        service.updateMe(new Types.ObjectId().toString(), { bio: 'hi' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('changeCiroId', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = new Date('2026-12-23T10:00:00.000Z');
    const userId = new Types.ObjectId().toString();

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(now.getTime());
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('stores the lowercase id with a 15-day cutoff and returns the profile', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        ciroId: 'new_user_a1b2',
      });
      (usersRepository.changeCiroId as jest.Mock).mockResolvedValue({
        _id: userId,
        ciroId: 'alice',
      });

      await expect(service.changeCiroId(userId, 'Alice')).resolves.toEqual({
        _id: userId,
        ciroId: 'alice',
        completionPercentage: 0,
        profileLink: profileLinkFor(userId, 'alice'),
        subscription: NO_BALANCE,
      });
      expect(usersRepository.changeCiroId).toHaveBeenCalledWith(
        userId,
        'alice',
        new Date(now.getTime() - 15 * DAY_MS),
        now,
      );
    });

    it('refuses a second change within 15 days and says when it is allowed', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        ciroId: 'alice',
        ciroIdChangedAt: new Date(now.getTime() - 14 * DAY_MS),
      });
      (usersRepository.changeCiroId as jest.Mock).mockResolvedValue(null);

      await expect(
        service.changeCiroId(userId, 'alice2'),
      ).rejects.toMatchObject({
        status: 409,
        response: {
          error: 'CIRO_ID_CHANGE_TOO_SOON',
          data: {
            nextChangeAt: new Date(now.getTime() + DAY_MS).toISOString(),
          },
        },
      });
    });

    it('does not write when the id is the current one, in any letter case', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        ciroId: 'alice',
      });

      await expect(
        service.changeCiroId(userId, 'ALICE'),
      ).resolves.toMatchObject({ ciroId: 'alice' });
      expect(usersRepository.changeCiroId).not.toHaveBeenCalled();
    });

    it('maps a duplicate id to CIRO_ID_TAKEN', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({});
      (usersRepository.changeCiroId as jest.Mock).mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
      );

      await expect(service.changeCiroId(userId, 'taken')).rejects.toMatchObject(
        { status: 409, response: { error: 'CIRO_ID_TAKEN' } },
      );
    });

    it('throws NotFoundException when the user no longer exists', async () => {
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue(null);

      await expect(
        service.changeCiroId(userId, 'alice'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('getByCiroId', () => {
    const viewerId = new Types.ObjectId();
    const ownerId = new Types.ObjectId();
    const profile = {
      _id: ownerId,
      name: 'Alice',
      ciroId: 'alice',
      avatarUrl: '/uploads/avatars/a.jpg',
      bio: 'Hi',
    };

    it('finds the user in any letter case, without the block list', async () => {
      (usersRepository.findByCiroId as jest.Mock).mockResolvedValue({
        ...profile,
        blockedUsers: [new Types.ObjectId()],
      });
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        blockedUsers: [],
      });

      await expect(
        service.getByCiroId(viewerId.toString(), 'Alice'),
      ).resolves.toEqual(profile);
      expect(usersRepository.findByCiroId).toHaveBeenCalledWith('alice');
    });

    it('throws NotFoundException for an unknown id', async () => {
      (usersRepository.findByCiroId as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getByCiroId(viewerId.toString(), 'nobody'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('opens a QR code only for the user it was made for, not the next owner of the ciroId', async () => {
      const previousOwnerId = new Types.ObjectId().toString();
      (usersRepository.findByCiroId as jest.Mock).mockResolvedValue({
        ...profile,
        blockedUsers: [],
      });
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        blockedUsers: [],
      });

      await expect(
        service.getByCiroId(
          viewerId.toString(),
          'Alice',
          profileCodeFor(ownerId.toString(), 'alice'),
        ),
      ).resolves.toEqual(profile);
      await expect(
        service.getByCiroId(
          viewerId.toString(),
          'alice',
          profileCodeFor(previousOwnerId, 'alice'),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each([
      ['the found user blocked the viewer', [viewerId], []],
      ['the viewer blocked the found user', [], [ownerId]],
    ])('throws NotFoundException when %s', async (_, byOwner, byViewer) => {
      (usersRepository.findByCiroId as jest.Mock).mockResolvedValue({
        ...profile,
        blockedUsers: byOwner,
      });
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        blockedUsers: byViewer,
      });

      await expect(
        service.getByCiroId(viewerId.toString(), 'alice'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('hides the photo and bio the user does not show to the viewer', async () => {
      const visibilityOf = jest.fn().mockResolvedValue({
        profilePhoto: false,
        about: false,
        lastSeen: true,
        status: true,
      });
      const withPrivacy = new UsersService(
        usersRepository as unknown as UsersRepository,
        subscriptions as unknown as SubscriptionsService,
        phoneLookups as unknown as PhoneLookupLimit,
        { visibilityOf } as unknown as UserSettingsReader,
      );
      (usersRepository.findByCiroId as jest.Mock).mockResolvedValue({
        ...profile,
        blockedUsers: [],
      });
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        blockedUsers: [],
      });

      await expect(
        withPrivacy.getByCiroId(viewerId.toString(), 'alice'),
      ).resolves.toEqual({ ...profile, avatarUrl: '', bio: '' });
      expect(visibilityOf).toHaveBeenCalledWith(
        viewerId.toString(),
        ownerId.toString(),
      );
    });
  });

  describe('profileCompletionPercentage', () => {
    it('is 0 for a fresh OTP account', () => {
      expect(profileCompletionPercentage({ name: 'Ciro User' })).toBe(0);
    });

    it('gives 25% per completed step', () => {
      expect(
        profileCompletionPercentage({
          name: 'Alice',
          avatarUrl: '/uploads/avatars/a.jpg',
          bio: '   ',
        }),
      ).toBe(50);
    });

    it('is 100 when every step is done', () => {
      expect(
        profileCompletionPercentage({
          name: 'Alice',
          avatarUrl: 'https://cdn.example.com/a.jpg',
          bio: 'Hi',
          email: 'a@example.com',
        }),
      ).toBe(100);
    });
  });

  describe('setAvatar', () => {
    it('stores the upload path, deletes the previous avatar file and returns the profile', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.replaceAvatarUrl as jest.Mock).mockResolvedValue({
        previousAvatarUrl: '/uploads/avatars/old.jpg',
      });
      (usersRepository.findProfileById as jest.Mock).mockResolvedValue({
        name: 'Alice',
        avatarUrl: '/uploads/avatars/new.jpg',
      });

      const result = await service.setAvatar(userId, 'new.jpg');

      expect(usersRepository.replaceAvatarUrl).toHaveBeenCalledWith(
        userId,
        '/uploads/avatars/new.jpg',
      );
      expect(removeAvatarFile).toHaveBeenCalledWith('/uploads/avatars/old.jpg');
      expect(removeAvatarFile).not.toHaveBeenCalledWith(
        '/uploads/avatars/new.jpg',
      );
      expect(result.avatarUrl).toBe('/uploads/avatars/new.jpg');
    });

    it('deletes the new file and throws NotFoundException when the user is gone', async () => {
      (usersRepository.replaceAvatarUrl as jest.Mock).mockResolvedValue(null);

      await expect(
        service.setAvatar(new Types.ObjectId().toString(), 'new.jpg'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(removeAvatarFile).toHaveBeenCalledWith('/uploads/avatars/new.jpg');
    });

    it('deletes the new file when the database write fails', async () => {
      (usersRepository.replaceAvatarUrl as jest.Mock).mockRejectedValue(
        new Error('db down'),
      );

      await expect(
        service.setAvatar(new Types.ObjectId().toString(), 'new.jpg'),
      ).rejects.toThrow('db down');
      expect(removeAvatarFile).toHaveBeenCalledWith('/uploads/avatars/new.jpg');
    });
  });

  describe('privacy settings', () => {
    it('fills defaults for an account that never saved privacy', async () => {
      (usersRepository.findSettings as jest.Mock).mockResolvedValue({
        value: undefined,
      });

      await expect(
        service.getPrivacy(new Types.ObjectId().toString()),
      ).resolves.toEqual({
        lastSeen: 'contacts',
        profilePhoto: 'everyone',
        about: 'contacts',
        status: 'contacts',
      });
    });

    it('writes only the keys sent and returns all four', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.updateSettings as jest.Mock).mockResolvedValue({
        value: { lastSeen: 'nobody' },
      });

      const result = await service.updatePrivacy(userId, {
        lastSeen: PrivacyAudience.NOBODY,
      });

      expect(usersRepository.updateSettings).toHaveBeenCalledWith(
        userId,
        'privacy',
        { lastSeen: 'nobody' },
      );
      expect(result).toEqual({
        lastSeen: 'nobody',
        profilePhoto: 'everyone',
        about: 'contacts',
        status: 'contacts',
      });
    });

    it('does not write for an empty body', async () => {
      (usersRepository.findSettings as jest.Mock).mockResolvedValue({
        value: {},
      });

      await service.updatePrivacy(new Types.ObjectId().toString(), {});

      expect(usersRepository.updateSettings).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the user is gone', async () => {
      (usersRepository.findSettings as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getPrivacy(new Types.ObjectId().toString()),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('notification settings', () => {
    it('defaults every switch to on', async () => {
      (usersRepository.findSettings as jest.Mock).mockResolvedValue({
        value: undefined,
      });

      await expect(
        service.getNotificationSettings(new Types.ObjectId().toString()),
      ).resolves.toEqual({
        messages: true,
        calls: true,
        status: true,
        app: true,
      });
    });

    it('writes only the switches sent, including false', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.updateSettings as jest.Mock).mockResolvedValue({
        value: { calls: false },
      });

      const result = await service.updateNotificationSettings(userId, {
        calls: false,
      });

      expect(usersRepository.updateSettings).toHaveBeenCalledWith(
        userId,
        'notificationSettings',
        { calls: false },
      );
      expect(result).toEqual({
        messages: true,
        calls: false,
        status: true,
        app: true,
      });
    });

    it('throws NotFoundException when the user is gone', async () => {
      (usersRepository.updateSettings as jest.Mock).mockResolvedValue(null);

      await expect(
        service.updateNotificationSettings(new Types.ObjectId().toString(), {
          app: false,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('changePhoneNumber', () => {
    it('stores the new number and returns the updated user', async () => {
      const userId = new Types.ObjectId().toString();
      const updated = { _id: userId, phoneNumber: '+966500000002' };
      (usersRepository.updatePhoneNumber as jest.Mock).mockResolvedValue(
        updated,
      );

      await expect(
        service.changePhoneNumber(userId, '+966500000002'),
      ).resolves.toBe(updated);
      expect(usersRepository.updatePhoneNumber).toHaveBeenCalledWith(
        userId,
        '+966500000002',
      );
    });

    it('maps a duplicate number to ConflictException', async () => {
      (usersRepository.updatePhoneNumber as jest.Mock).mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
      );

      await expect(
        service.changePhoneNumber(new Types.ObjectId().toString(), '+1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws NotFoundException when the user is gone', async () => {
      (usersRepository.updatePhoneNumber as jest.Mock).mockResolvedValue(null);

      await expect(
        service.changePhoneNumber(new Types.ObjectId().toString(), '+1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('updateLocation (018-snap-map-realtime, FR-003b)', () => {
    it('persists coordinates with a server-assigned locationUpdatedAt and returns it', async () => {
      const userId = new Types.ObjectId().toString();

      const result = await service.updateLocation(userId, 31.2, 30.05);

      expect(usersRepository.updateOne).toHaveBeenCalledWith(
        { _id: userId },
        {
          $set: {
            location: { type: 'Point', coordinates: [31.2, 30.05] },
            locationUpdatedAt: result,
            isSharingLocation: true,
          },
        },
      );
      expect(result).toBeInstanceOf(Date);
    });
  });

  describe('Ghost Mode (FR-011/013)', () => {
    it('setGhostMode persists the flag', async () => {
      const userId = new Types.ObjectId().toString();
      await service.setGhostMode(userId, true);
      expect(usersRepository.updateOne).toHaveBeenCalledWith(
        { _id: userId },
        { isGhostMode: true },
      );
    });

    it('isGhostMode reads the persisted flag', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.findById as jest.Mock).mockResolvedValue({
        isGhostMode: true,
      });
      await expect(service.isGhostMode(userId)).resolves.toBe(true);
    });

    it('isGhostMode defaults to false when unset', async () => {
      const userId = new Types.ObjectId().toString();
      (usersRepository.findById as jest.Mock).mockResolvedValue({});
      await expect(service.isGhostMode(userId)).resolves.toBe(false);
    });
  });

  describe('getNearbyUsers (SC-001/006) — authorization scoping passthrough', () => {
    it('forwards the allowed-ids set to the repository unchanged', async () => {
      const userId = new Types.ObjectId().toString();
      await service.getNearbyUsers(userId, 31.2, 30.05, 10, ['a', 'b']);
      expect(usersRepository.getNearbyUsers).toHaveBeenCalledWith(
        userId,
        31.2,
        30.05,
        10,
        ['a', 'b'],
      );
    });
  });
});
