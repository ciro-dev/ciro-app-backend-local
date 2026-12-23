import { Model, Types } from 'mongoose';
import { UserDocument } from '../users/schemas/user.schema';

const HASHTAG_RE = /#([a-zA-Z0-9_]+)/g;
const MENTION_RE = /@([a-zA-Z0-9_]+)/g;

/**
 * FR-047: parses a reel description into normalized hashtags and resolved
 * mentions. Only `@ciroId`s that match an existing account become
 * mentions (FR-047) — unresolved ones stay as plain text on the client.
 */
export async function parseHashtagsAndMentions(
  description: string,
  userModel: Model<UserDocument>,
): Promise<{
  hashtags: string[];
  mentions: { userId: string; ciroId: string }[];
}> {
  const hashtags = [
    ...new Set(
      [...description.matchAll(HASHTAG_RE)].map((m) => m[1].toLowerCase()),
    ),
  ];

  const candidateCiroIds = [
    ...new Set(
      [...description.matchAll(MENTION_RE)].map((m) => m[1].toLowerCase()),
    ),
  ];
  if (candidateCiroIds.length === 0) {
    return { hashtags, mentions: [] };
  }

  const resolved = await userModel
    .find({ ciroId: { $in: candidateCiroIds } })
    .select('_id ciroId')
    .lean()
    .exec();

  const mentions = resolved.map((u) => ({
    userId: u._id.toString(),
    ciroId: u.ciroId as string,
  }));

  return { hashtags, mentions };
}

/**
 * A reel's description and mentions with each mentioned user's current
 * ciroId. The stored reel keeps the ciroId as it was written; users can
 * change theirs later. Matching goes through `userId`, so an old ciroId that
 * now belongs to someone else still points to the right user.
 * [currentCiroIds] maps user id to ciroId; a user missing from it (deleted
 * account) keeps the stored one. Unresolved `@text` is left as it is.
 */
export function withCurrentCiroIds(
  reel: {
    description: string;
    mentions: { userId: Types.ObjectId; ciroId: string }[];
  },
  currentCiroIds: Map<string, string | undefined>,
): { description: string; mentions: { userId: string; ciroId: string }[] } {
  const currentByWritten = new Map<string, string>();
  const mentions = reel.mentions.map((m) => {
    const userId = m.userId.toString();
    const ciroId = currentCiroIds.get(userId) ?? m.ciroId;
    currentByWritten.set(m.ciroId, ciroId);
    return { userId, ciroId };
  });
  const description = reel.description.replace(
    MENTION_RE,
    (text: string, written: string) => {
      const ciroId = currentByWritten.get(written.toLowerCase());
      return ciroId === undefined ? text : `@${ciroId}`;
    },
  );
  return { description, mentions };
}
