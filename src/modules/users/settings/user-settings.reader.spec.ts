import { Types } from 'mongoose';
import { PrivacyAudience } from '../schemas/user.schema';
import {
  FULLY_VISIBLE,
  UserSettingsReader,
  maskProfile,
} from './user-settings.reader';

interface FakeUser {
  _id: Types.ObjectId;
  phoneNumber?: string;
  syncedContacts?: string[];
  privacy?: Record<string, PrivacyAudience>;
  notificationSettings?: Record<string, boolean>;
  blockedUsers?: Types.ObjectId[];
  bannedAt?: Date;
}

/**
 * A tiny in-memory stand-in for the User model: supports the filters the
 * reader uses (`_id: { $in }`, `syncedContacts: phone`,
 * `phoneNumber: { $in }`, `blockedUsers: id`, `bannedAt: { $exists }`) and
 * the `.select().lean().exec()` chain.
 */
interface FakeFilter {
  _id?: { $in?: Types.ObjectId[] };
  syncedContacts?: unknown;
  phoneNumber?: { $in?: string[] };
  blockedUsers?: Types.ObjectId;
  bannedAt?: { $exists: true };
}

function fakeUserModel(users: FakeUser[]) {
  const chain = (result: unknown) => ({
    select: () => ({ lean: () => ({ exec: () => Promise.resolve(result) }) }),
  });
  const matches = (u: FakeUser, filter: FakeFilter) => {
    const ids = filter._id?.$in;
    if (ids && !ids.some((id) => id.equals(u._id))) return false;
    const contact = filter.syncedContacts;
    if (
      typeof contact === 'string' &&
      !(u.syncedContacts ?? []).includes(contact)
    ) {
      return false;
    }
    const blocked = filter.blockedUsers;
    if (blocked && !(u.blockedUsers ?? []).some((id) => id.equals(blocked))) {
      return false;
    }
    if (filter.bannedAt && !u.bannedAt) return false;
    const phones = filter.phoneNumber?.$in;
    if (phones && !(u.phoneNumber && phones.includes(u.phoneNumber))) {
      return false;
    }
    return true;
  };
  return {
    findById: jest.fn((id: Types.ObjectId) =>
      chain(users.find((u) => u._id.equals(id)) ?? null),
    ),
    find: jest.fn((filter: FakeFilter) =>
      chain(users.filter((u) => matches(u, filter))),
    ),
  };
}

const newId = () => new Types.ObjectId();

describe('UserSettingsReader', () => {
  const viewer: FakeUser = { _id: newId(), phoneNumber: '+966500000001' };
  const stranger: FakeUser = { _id: newId(), phoneNumber: '+966500000009' };
  // Has the viewer in their address book; default privacy.
  const friend: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000002',
    syncedContacts: [viewer.phoneNumber!],
  };
  // Default privacy, but the viewer is not in their address book.
  const notFriend: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000003',
    syncedContacts: ['+966599999999'],
  };
  const open: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000004',
    privacy: {
      lastSeen: PrivacyAudience.EVERYONE,
      profilePhoto: PrivacyAudience.EVERYONE,
      about: PrivacyAudience.EVERYONE,
      status: PrivacyAudience.EVERYONE,
    },
  };
  const closed: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000005',
    syncedContacts: [viewer.phoneNumber!],
    privacy: {
      lastSeen: PrivacyAudience.NOBODY,
      profilePhoto: PrivacyAudience.NOBODY,
      about: PrivacyAudience.NOBODY,
      status: PrivacyAudience.NOBODY,
    },
    notificationSettings: { messages: false },
  };

  // Both share everything with everyone, but one blocked the other.
  const blocked: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000006',
    privacy: open.privacy,
  };
  const blocker: FakeUser = {
    _id: newId(),
    phoneNumber: '+966500000007',
    privacy: open.privacy,
    blockedUsers: [blocked._id],
  };

  const model = fakeUserModel([
    viewer,
    stranger,
    friend,
    notFriend,
    open,
    closed,
    blocked,
    blocker,
  ]);
  const reader = new UserSettingsReader(model as never);
  const id = (u: FakeUser) => u._id.toString();

  describe('visibilityFor (viewer-centric)', () => {
    it('shows everything of the viewer to themselves', async () => {
      const result = await reader.visibilityFor(id(viewer), [id(viewer)]);
      expect(result.get(id(viewer))).toEqual(FULLY_VISIBLE);
    });

    it('applies the defaults: photo to everyone, the rest to contacts', async () => {
      const result = await reader.visibilityFor(id(viewer), [
        id(friend),
        id(notFriend),
      ]);
      expect(result.get(id(friend))).toEqual(FULLY_VISIBLE);
      expect(result.get(id(notFriend))).toEqual({
        profilePhoto: true,
        about: false,
        lastSeen: false,
        status: false,
      });
    });

    it('"contacts" means the viewer is in the owner\'s address book, not the reverse', async () => {
      // The viewer having the owner's number does not count.
      const result = await reader.visibilityFor(id(friend), [id(viewer)]);
      expect(result.get(id(viewer))?.lastSeen).toBe(false);
    });

    it('"everyone" and "nobody" ignore contacts', async () => {
      const result = await reader.visibilityFor(id(viewer), [
        id(open),
        id(closed),
      ]);
      expect(result.get(id(open))).toEqual(FULLY_VISIBLE);
      expect(result.get(id(closed))).toEqual({
        profilePhoto: false,
        about: false,
        lastSeen: false,
        status: false,
      });
    });

    it('treats an unknown owner with the defaults', async () => {
      const ghost = newId().toString();
      const result = await reader.visibilityFor(id(viewer), [ghost]);
      expect(result.get(ghost)).toEqual({
        profilePhoto: true,
        about: false,
        lastSeen: false,
        status: false,
      });
    });
  });

  describe('after a block', () => {
    const nothing = {
      profilePhoto: false,
      about: false,
      lastSeen: false,
      status: false,
    };

    it.each([
      ['the blocked person', blocked, blocker],
      ['the person who blocked', blocker, blocked],
    ])('%s sees nothing of the other', async (_who, viewing, owner) => {
      const asViewer = await reader.visibilityFor(id(viewing), [
        id(owner),
        id(open),
      ]);
      expect(asViewer.get(id(owner))).toEqual(nothing);
      expect(asViewer.get(id(open))).toEqual(FULLY_VISIBLE);

      const toViewers = await reader.visibilityToViewers(id(owner), [
        id(viewing),
        id(viewer),
      ]);
      expect(toViewers.get(id(viewing))).toEqual(nothing);
      expect(toViewers.get(id(viewer))).toEqual(FULLY_VISIBLE);
    });

    it('blockedEitherWay names both sides, and nobody for a bad id', async () => {
      await expect(reader.blockedEitherWay(id(blocker))).resolves.toEqual(
        new Set([id(blocked)]),
      );
      await expect(reader.blockedEitherWay(id(blocked))).resolves.toEqual(
        new Set([id(blocker)]),
      );
      await expect(reader.blockedEitherWay('not-an-id')).resolves.toEqual(
        new Set(),
      );
    });
  });

  describe('visibilityToViewers (owner-centric)', () => {
    it('gives each viewer what the owner shows them', async () => {
      const result = await reader.visibilityToViewers(id(friend), [
        id(viewer),
        id(stranger),
        id(friend),
      ]);
      expect(result.get(id(viewer))).toEqual(FULLY_VISIBLE);
      expect(result.get(id(stranger))?.status).toBe(false);
      expect(result.get(id(friend))).toEqual(FULLY_VISIBLE);
    });
  });

  it('publicVisibilityFor counts only "everyone"', async () => {
    const result = await reader.publicVisibilityFor([id(friend), id(open)]);
    expect(result.get(id(friend))).toEqual({
      profilePhoto: true,
      about: false,
      lastSeen: false,
      status: false,
    });
    expect(result.get(id(open))).toEqual(FULLY_VISIBLE);
  });

  it('audienceOf returns the saved choice or the default', async () => {
    await expect(reader.audienceOf(id(closed), 'lastSeen')).resolves.toBe(
      PrivacyAudience.NOBODY,
    );
    await expect(reader.audienceOf(id(friend), 'lastSeen')).resolves.toBe(
      PrivacyAudience.CONTACTS,
    );
  });

  it('audiencesOf returns one choice per owner', async () => {
    const result = await reader.audiencesOf([id(open), id(friend)], 'status');
    expect(result.get(id(open))).toBe(PrivacyAudience.EVERYONE);
    expect(result.get(id(friend))).toBe(PrivacyAudience.CONTACTS);
  });

  it("contactIdsAmong finds the candidates in the owner's address book", async () => {
    const result = await reader.contactIdsAmong(id(friend), [
      id(viewer),
      id(stranger),
    ]);
    expect([...result]).toEqual([id(viewer)]);
  });

  describe('pushEnabled', () => {
    it('is on by default', async () => {
      await expect(reader.pushEnabled(id(friend), 'messages')).resolves.toBe(
        true,
      );
    });

    it('follows a saved switch', async () => {
      await expect(reader.pushEnabled(id(closed), 'messages')).resolves.toBe(
        false,
      );
      await expect(reader.pushEnabled(id(closed), 'app')).resolves.toBe(true);
    });

    it('fails open on a bad id or a read error', async () => {
      await expect(reader.pushEnabled('not-an-id', 'app')).resolves.toBe(true);
      const broken = new UserSettingsReader({
        findById: () => ({
          select: () => ({
            lean: () => ({
              exec: () => Promise.reject(new Error('down')),
            }),
          }),
        }),
      } as never);
      await expect(broken.pushEnabled(id(friend), 'app')).resolves.toBe(true);
    });
  });
});

describe('maskProfile', () => {
  const hidden = {
    profilePhoto: false,
    about: false,
    lastSeen: false,
    status: false,
  };

  it('blanks the hidden fields and removes the last-seen keys', () => {
    const user = {
      name: 'A',
      avatarUrl: '/uploads/a.jpg',
      bio: 'hi',
      isOnline: true,
      updatedAt: new Date(),
    };
    expect(maskProfile(user, hidden, ['updatedAt'])).toEqual({
      name: 'A',
      avatarUrl: '',
      bio: '',
      isOnline: false,
    });
  });

  it('adds no keys the object did not have', () => {
    expect(maskProfile({ name: 'A' }, hidden)).toEqual({ name: 'A' });
  });

  it('leaves the object alone when everything is visible or unknown', () => {
    const user = { avatarUrl: 'x', bio: 'y', isOnline: true };
    expect(maskProfile({ ...user }, FULLY_VISIBLE)).toEqual(user);
    expect(maskProfile({ ...user }, undefined)).toEqual(user);
  });
});
