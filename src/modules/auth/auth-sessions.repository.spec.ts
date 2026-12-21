import { Types } from 'mongoose';
import { AuthSessionsRepository } from './auth-sessions.repository';
import {
  AuthSessionSchema,
  LEGACY_ACTIVE_SESSION_INDEX,
} from './schemas/auth-session.schema';

function makeModel(indexNames: string[] | Error) {
  const collection = {
    indexes: jest.fn(() =>
      indexNames instanceof Error
        ? Promise.reject(indexNames)
        : Promise.resolve(indexNames.map((name) => ({ name }))),
    ),
    dropIndex: jest.fn().mockResolvedValue(undefined),
  };
  const exec = jest.fn().mockResolvedValue({ modifiedCount: 1 });
  const findExec = jest.fn().mockResolvedValue([]);
  const model = {
    init: jest.fn().mockResolvedValue(undefined),
    createIndexes: jest.fn().mockResolvedValue(undefined),
    create: jest.fn((doc: unknown) => Promise.resolve(doc)),
    find: jest.fn(() => ({ lean: () => ({ exec: findExec }) })),
    updateMany: jest.fn(() => ({ exec })),
    updateOne: jest.fn(() => ({ exec })),
    collection,
  };
  return { model, collection, exec, findExec };
}

describe('AuthSessionsRepository', () => {
  describe('schema indexes', () => {
    it('keeps one active watch session per user and no limit on phone sessions', () => {
      const unique = AuthSessionSchema.indexes().filter(
        ([, options]) => (options as { unique?: boolean }).unique,
      );
      expect(unique).toEqual([
        [
          { userId: 1, deviceType: 1 },
          expect.objectContaining({
            partialFilterExpression: { status: 'active', deviceType: 'watch' },
          }),
        ],
      ]);
    });
  });

  describe('dropLegacyActiveIndex (migration)', () => {
    it('drops the old index and builds the new one', async () => {
      const { model, collection } = makeModel([
        '_id_',
        LEGACY_ACTIVE_SESSION_INDEX,
      ]);
      const repo = new AuthSessionsRepository(model as never);

      await expect(repo.dropLegacyActiveIndex()).resolves.toBe(true);
      expect(collection.dropIndex).toHaveBeenCalledWith(
        LEGACY_ACTIVE_SESSION_INDEX,
      );
      expect(model.createIndexes).toHaveBeenCalled();
    });

    it('does nothing once the old index is gone', async () => {
      const { model, collection } = makeModel([
        '_id_',
        'one_active_watch_session_per_user',
      ]);
      const repo = new AuthSessionsRepository(model as never);

      await expect(repo.dropLegacyActiveIndex()).resolves.toBe(false);
      expect(collection.dropIndex).not.toHaveBeenCalled();
    });

    it('does nothing when the collection does not exist yet', async () => {
      const { model, collection } = makeModel(new Error('ns does not exist'));
      const repo = new AuthSessionsRepository(model as never);

      await expect(repo.dropLegacyActiveIndex()).resolves.toBe(false);
      expect(collection.dropIndex).not.toHaveBeenCalled();
    });

    it('tolerates another instance dropping the index first', async () => {
      const { model, collection } = makeModel([LEGACY_ACTIVE_SESSION_INDEX]);
      collection.dropIndex.mockRejectedValue({ code: 27 });
      const repo = new AuthSessionsRepository(model as never);

      await expect(repo.dropLegacyActiveIndex()).resolves.toBe(true);
      expect(model.createIndexes).toHaveBeenCalled();
    });

    it('never fails the boot', async () => {
      const { model, collection } = makeModel([LEGACY_ACTIVE_SESSION_INDEX]);
      collection.dropIndex.mockRejectedValue({ code: 13, message: 'denied' });
      const repo = new AuthSessionsRepository(model as never);

      await expect(repo.onModuleInit()).resolves.toBeUndefined();
    });
  });

  it('create stores a watch session by default, or a phone session', async () => {
    const { model } = makeModel([]);
    const repo = new AuthSessionsRepository(model as never);
    const userId = new Types.ObjectId().toString();

    await repo.create(userId, 'h1');
    await repo.create(userId, 'h2', undefined, 'phone');

    expect(model.create.mock.calls.map(([d]) => d)).toEqual([
      expect.objectContaining({ deviceType: 'watch', refreshTokenHash: 'h1' }),
      expect.objectContaining({ deviceType: 'phone', refreshTokenHash: 'h2' }),
    ]);
  });

  describe('phone session expiry', () => {
    it('has a TTL index that deletes only phone sessions once expired', () => {
      const ttl = AuthSessionSchema.indexes().find(
        ([, options]) =>
          (options as { expireAfterSeconds?: number }).expireAfterSeconds !==
          undefined,
      );
      expect(ttl).toEqual([
        { expiresAt: 1 },
        expect.objectContaining({
          expireAfterSeconds: 0,
          partialFilterExpression: { deviceType: 'phone' },
        }),
      ]);
    });

    it('create stores expiresAt when given, and leaves it out otherwise', async () => {
      const { model } = makeModel([]);
      const repo = new AuthSessionsRepository(model as never);
      const expiresAt = new Date('2027-01-01T00:00:00Z');

      await repo.create(
        new Types.ObjectId().toString(),
        'h',
        undefined,
        'phone',
        expiresAt,
      );
      await repo.create(new Types.ObjectId().toString(), 'h');

      expect(model.create.mock.calls[0][0]).toMatchObject({ expiresAt });
      expect(model.create.mock.calls[1][0]).not.toHaveProperty('expiresAt');
    });

    it('rotate moves expiresAt to the new token', async () => {
      const exec = jest.fn().mockResolvedValue({});
      const findOneAndUpdate = jest.fn(() => ({ exec }));
      const repo = new AuthSessionsRepository({ findOneAndUpdate } as never);
      const id = new Types.ObjectId();
      const expiresAt = new Date('2027-01-01T00:00:00Z');

      await repo.rotate(id, 'old', 'new', expiresAt);

      expect(findOneAndUpdate).toHaveBeenCalledWith(
        { _id: id, status: 'active', refreshTokenHash: 'old' },
        {
          $set: expect.objectContaining({
            refreshTokenHash: 'new',
            expiresAt,
          }) as unknown,
        },
        { returnDocument: 'after' },
      );
    });
  });

  describe('revokePhoneSession (logout)', () => {
    it('revokes that phone session only while the hash is still current', async () => {
      const { model } = makeModel([]);
      const repo = new AuthSessionsRepository(model as never);
      const sid = new Types.ObjectId();
      const userId = new Types.ObjectId();

      await expect(
        repo.revokePhoneSession(sid.toString(), userId.toString(), 'h1'),
      ).resolves.toBe(true);

      expect(model.updateOne).toHaveBeenCalledWith(
        {
          _id: sid,
          userId,
          deviceType: 'phone',
          status: 'active',
          refreshTokenHash: 'h1',
        },
        {
          $set: expect.objectContaining({
            status: 'revoked',
            revokedReason: 'logout',
          }) as unknown,
        },
      );
    });

    it('reports false when nothing matched, and ignores a malformed id', async () => {
      const { model, exec } = makeModel([]);
      exec.mockResolvedValue({ modifiedCount: 0 });
      const repo = new AuthSessionsRepository(model as never);
      const userId = new Types.ObjectId().toString();

      await expect(
        repo.revokePhoneSession(new Types.ObjectId().toString(), userId, 'h'),
      ).resolves.toBe(false);
      await expect(
        repo.revokePhoneSession('not-an-id', userId, 'h'),
      ).resolves.toBe(false);
      expect(model.updateOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('revokeActiveForUser', () => {
    it('revokes only watch sessions', async () => {
      const { model } = makeModel([]);
      const repo = new AuthSessionsRepository(model as never);

      await repo.revokeActiveForUser(
        new Types.ObjectId().toString(),
        'replaced',
      );

      expect(model.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ deviceType: 'watch', status: 'active' }),
        expect.anything(),
      );
    });

    it('returns the ids of the sessions it revoked, read with the same filter', async () => {
      const { model, findExec } = makeModel([]);
      const sid = new Types.ObjectId();
      findExec.mockResolvedValue([{ _id: sid }]);
      const repo = new AuthSessionsRepository(model as never);
      const userId = new Types.ObjectId();

      await expect(
        repo.revokeActiveForUser(userId.toString(), 'unlinked'),
      ).resolves.toEqual([sid.toString()]);

      const filter = { userId, deviceType: 'watch', status: 'active' };
      expect(model.find).toHaveBeenCalledWith(filter, { _id: 1 });
      expect(model.updateMany).toHaveBeenCalledWith(filter, expect.anything());
    });

    it('returns an empty list when no watch session was active', async () => {
      const { model } = makeModel([]);
      const repo = new AuthSessionsRepository(model as never);

      await expect(
        repo.revokeActiveForUser(new Types.ObjectId().toString(), 'logout'),
      ).resolves.toEqual([]);
    });
  });
});
