import { Model, Types } from 'mongoose';
import { UserDocument } from './schemas/user.schema';

/**
 * Everyone in a block with [userId]: the people they blocked and the people
 * who blocked them. A block works in both directions, so callers never need
 * to know who started it, and must not tell the user. A banned person is in a
 * block with everybody, so all their content disappears, and comes back if
 * the ban was a mistake.
 */
export async function blockedEitherWay(
  userModel: Model<UserDocument>,
  userId: string,
): Promise<Set<string>> {
  const id = new Types.ObjectId(userId);
  const [user, blockers, banned] = await Promise.all([
    userModel.findById(id).select('blockedUsers').lean().exec(),
    userModel.find({ blockedUsers: id }).select('_id').lean().exec(),
    userModel
      .find({ bannedAt: { $exists: true } })
      .select('_id')
      .lean()
      .exec(),
  ]);
  return new Set(
    [
      ...(user?.blockedUsers ?? []),
      ...blockers.map((b) => b._id),
      ...banned.map((b) => b._id),
    ].map(String),
  );
}
