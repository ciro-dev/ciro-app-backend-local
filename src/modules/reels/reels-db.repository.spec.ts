import { unlink } from 'fs/promises';
import { Types } from 'mongoose';
import { ReelsDbRepository } from './reels-db.repository';

jest.mock('fs/promises', () => ({ unlink: jest.fn() }));

/** A model whose reads answer `rows` and whose deletes find something. */
function fakeModel(rows: unknown[] = []) {
  const found = { exec: () => Promise.resolve(rows) };
  const model = {
    find: jest.fn(() => ({
      ...found,
      lean: () => found,
      select: () => ({ lean: () => found }),
    })),
    deleteOne: jest.fn(() => ({
      exec: () => Promise.resolve({ deletedCount: 1 }),
    })),
    deleteMany: jest.fn(() => ({ exec: () => Promise.resolve({}) })),
    updateMany: jest.fn(() => ({ exec: () => Promise.resolve({}) })),
    updateOne: jest.fn(() => ({ exec: () => Promise.resolve({}) })),
    findOneAndUpdate: jest.fn(),
    // Answers the first of `rows`, as if it was still there.
    findByIdAndDelete: jest.fn(() => ({
      select: () => ({
        lean: () => ({ exec: () => Promise.resolve(rows[0] ?? null) }),
      }),
    })),
  };
  return model;
}

describe('ReelsDbRepository deleteAllOfUser (account deletion)', () => {
  const userId = new Types.ObjectId();
  const otherId = new Types.ObjectId();
  const ownReel = {
    _id: new Types.ObjectId(),
    creatorId: userId,
    videoUrl: '/uploads/reels/own.mp4',
    thumbnailUrl: 'https://cdn.example.com/own.jpg',
  };
  const likedReelId = new Types.ObjectId();
  let models: Record<string, ReturnType<typeof fakeModel>>;
  let countedDown: { userId: Types.ObjectId; counter: string }[];
  let repository: ReelsDbRepository;

  beforeEach(() => {
    (unlink as jest.Mock).mockReset().mockResolvedValue(undefined);
    models = {
      reel: fakeModel([ownReel]),
      like: fakeModel([{ _id: new Types.ObjectId(), videoId: likedReelId }]),
      save: fakeModel(),
      view: fakeModel(),
      share: fakeModel(),
      comment: fakeModel([{ _id: new Types.ObjectId(), videoId: likedReelId }]),
      follow: fakeModel([
        { _id: new Types.ObjectId(), followerId: userId, followeeId: otherId },
        { _id: new Types.ObjectId(), followerId: otherId, followeeId: userId },
      ]),
      user: fakeModel(),
      event: fakeModel(),
      report: fakeModel(),
      repost: fakeModel(),
    };
    models.reel.findOneAndUpdate.mockReturnValue({
      select: () => ({
        lean: () => ({ exec: () => Promise.resolve({ creatorId: otherId }) }),
      }),
    });
    countedDown = [];
    models.user.updateOne.mockImplementation(((
      filter: { _id: Types.ObjectId },
      update: { $inc: Record<string, number> },
    ) => {
      const [counter] = Object.keys(update.$inc);
      countedDown.push({ userId: filter._id, counter });
      const query: Record<string, () => unknown> = {
        where: () => query,
        gt: () => query,
        exec: () => Promise.resolve({}),
      };
      return query;
    }) as never);
    repository = new ReelsDbRepository(
      models.reel as never,
      models.like as never,
      models.save as never,
      models.view as never,
      models.share as never,
      models.comment as never,
      models.follow as never,
      models.user as never,
      models.event as never,
      models.report as never,
      models.repost as never,
      {} as never,
    );
  });

  it("deletes the user's reels with their local files and everything on them", async () => {
    await repository.deleteAllOfUser(userId.toString());

    expect(models.reel.find).toHaveBeenCalledWith({ creatorId: userId });
    expect(models.reel.deleteOne).toHaveBeenCalledWith({ _id: ownReel._id });
    // The thumbnail is on a CDN, so only the video is a local file.
    expect(unlink).toHaveBeenCalledTimes(1);
    for (const model of [
      'like',
      'save',
      'view',
      'share',
      'comment',
      'repost',
    ]) {
      expect(models[model].deleteMany).toHaveBeenCalledWith({
        videoId: ownReel._id,
      });
    }
  });

  it("lowers other people's counters by what the user's likes, comments and follows added", async () => {
    await repository.deleteAllOfUser(userId.toString());

    expect(models.reel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: likedReelId, likesCount: { $gt: 0 } },
      { $inc: { likesCount: -1 } },
      { timestamps: false },
    );
    expect(models.reel.updateOne).toHaveBeenCalledWith(
      { _id: likedReelId, commentsCount: { $gt: 0 } },
      { $inc: { commentsCount: -1 } },
      { timestamps: false },
    );
    expect(countedDown).toEqual([
      { userId: otherId, counter: 'totalLikes' },
      { userId: otherId, counter: 'followersCount' },
      { userId: otherId, counter: 'followingCount' },
    ]);
  });

  it('counts nothing down when another run already deleted the row', async () => {
    for (const model of ['like', 'follow']) {
      models[model].deleteOne.mockReturnValue({
        exec: () => Promise.resolve({ deletedCount: 0 }),
      });
    }
    models.comment.findByIdAndDelete.mockReturnValue({
      select: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }),
    });

    await repository.deleteAllOfUser(userId.toString());

    expect(models.reel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(models.reel.updateOne).not.toHaveBeenCalled();
    expect(countedDown).toEqual([]);
  });

  it('keeps reports for moderation', async () => {
    await repository.deleteAllOfUser(userId.toString());

    expect(models.report.deleteMany).not.toHaveBeenCalled();
    expect(models.report.deleteOne).not.toHaveBeenCalled();
  });
});
