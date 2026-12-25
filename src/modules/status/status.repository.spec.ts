import { unlink } from 'fs/promises';
import { resolve } from 'path';
import { Types } from 'mongoose';
import { STATUS_UPLOAD_DIR } from './status-media';
import { StatusRepository } from './status.repository';

jest.mock('fs/promises', () => ({ unlink: jest.fn() }));

describe('StatusRepository deleteAllOfUser (account deletion)', () => {
  const userId = new Types.ObjectId();
  const unlinkMock = unlink as jest.Mock;
  let own: { _id: Types.ObjectId; mediaUrl?: string }[];
  let calls: string[];
  let model: Record<string, jest.Mock>;
  let repository: StatusRepository;

  beforeEach(() => {
    own = [
      { _id: new Types.ObjectId(), mediaUrl: '/status/media/s1/photo.jpg' },
      { _id: new Types.ObjectId() },
    ];
    calls = [];
    unlinkMock.mockReset().mockImplementation((path: string) => {
      calls.push(`unlink ${path}`);
      return Promise.resolve();
    });
    model = {
      find: jest.fn(() => ({
        select: () => ({ lean: () => ({ exec: () => Promise.resolve(own) }) }),
      })),
      deleteOne: jest.fn(() => ({
        exec: () => {
          calls.push('deleteOne');
          return Promise.resolve({ deletedCount: 1 });
        },
      })),
      updateMany: jest.fn(() => ({ exec: () => Promise.resolve({}) })),
    };
    repository = new StatusRepository(model as never, {} as never);
  });

  it("deletes the user's own statuses, each file before its status", async () => {
    await repository.deleteAllOfUser(userId.toString());

    expect(model.find).toHaveBeenCalledWith({ authorId: userId });
    expect(calls).toEqual([
      `unlink ${resolve(STATUS_UPLOAD_DIR, 'photo.jpg')}`,
      'deleteOne',
      'deleteOne',
    ]);
    expect(model.deleteOne).toHaveBeenNthCalledWith(1, { _id: own[0]._id });
    expect(model.deleteOne).toHaveBeenNthCalledWith(2, { _id: own[1]._id });
  });

  it('deletes the status even when its file is already gone', async () => {
    unlinkMock.mockRejectedValue(new Error('ENOENT'));

    await repository.deleteAllOfUser(userId.toString());

    expect(model.deleteOne).toHaveBeenCalledTimes(2);
  });

  it("takes the user out of everyone else's views, reactions and audience", async () => {
    await repository.deleteAllOfUser(userId.toString());

    expect(model.updateMany).toHaveBeenCalledWith(
      {
        $or: [
          { 'views.userId': userId },
          { 'reactions.userId': userId },
          { audience: userId },
        ],
      },
      { $pull: { views: { userId }, reactions: { userId }, audience: userId } },
      { timestamps: false },
    );
  });
});
