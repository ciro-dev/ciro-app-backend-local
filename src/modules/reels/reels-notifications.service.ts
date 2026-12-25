import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import type { PushLocale } from '../notifications/device-token.schema';
import { PushService } from '../notifications/push.service';
import { User, UserDocument } from '../users/schemas/user.schema';
import {
  NotificationEvent,
  NotificationEventDocument,
  NotificationEventType,
} from './schemas/notification-event.schema';

/** The title is the name of the person who did it, or the name of the app. */
const TEXT: Record<NotificationEventType, Record<PushLocale, string>> = {
  [NotificationEventType.NEW_FOLLOWER]: {
    en: 'started following you',
    ar: 'بدأ بمتابعتك',
  },
  [NotificationEventType.REEL_LIKE]: {
    en: 'liked your reel',
    ar: 'أعجب بالريل الخاص بك',
  },
  [NotificationEventType.REEL_MENTION]: {
    en: 'mentioned you in a reel',
    ar: 'أشار إليك في ريل',
  },
  [NotificationEventType.REEL_REJECTED]: {
    en: 'Your reel was removed because it breaks the community rules',
    ar: 'تمت إزالة الريل الخاص بك لمخالفته إرشادات المجتمع',
  },
};
const SOMEONE: Record<PushLocale, string> = { en: 'Someone', ar: 'مستخدم' };

/** The app makes this Android channel at its first start. */
const ANDROID_CHANNEL = 'ciro_chat_reels';

/**
 * FR-054: durable notification events, and a push for each one in the language
 * of the phone.
 *
 * A user's own actions on their own content never notify (self-events are
 * rejected below). Re-doing the same action after undoing it (unlike/
 * re-like, unfollow/re-follow) does not re-notify — the unique index on
 * `notification_events` makes a duplicate write a silent no-op.
 */
@Injectable()
export class ReelsNotificationsService {
  constructor(
    @InjectModel(NotificationEvent.name)
    private readonly eventModel: Model<NotificationEventDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly pushService: PushService,
  ) {}

  async notifyNewFollower(params: {
    actorId: string;
    recipientId: string;
  }): Promise<void> {
    await this.notify(NotificationEventType.NEW_FOLLOWER, params);
  }

  async notifyReelLike(params: {
    actorId: string;
    recipientId: string;
    reelId: string;
  }): Promise<void> {
    await this.notify(NotificationEventType.REEL_LIKE, params);
  }

  /**
   * FR-047/054: called when a reel is published. The demo seed does not call
   * it, so seeded content never sends mention pushes at boot.
   */
  async notifyMentions(params: {
    actorId: string;
    reelId: string;
    mentions: { userId: string; ciroId: string }[];
  }): Promise<void> {
    const { actorId, reelId } = params;
    for (const { userId: recipientId } of params.mentions) {
      await this.notify(NotificationEventType.REEL_MENTION, {
        actorId,
        recipientId,
        reelId,
      });
    }
  }

  /**
   * v3 (FR-064): the moderation worker rejected an uploaded reel. A clean
   * publish is deliberately silent (clarified).
   */
  async notifyReelRejected(params: {
    recipientId: string;
    reelId: string;
  }): Promise<void> {
    await this.notify(NotificationEventType.REEL_REJECTED, {
      ...params,
      actorId: null,
    });
  }

  /**
   * The in-app event row is always recorded; only the push follows the
   * recipient's `app` notification switch. No actor means the app itself.
   */
  private async notify(
    type: NotificationEventType,
    event: { actorId: string | null; recipientId: string; reelId?: string },
  ): Promise<void> {
    const { actorId, recipientId, reelId } = event;
    if (actorId === recipientId) return;
    if (!(await this.recordEvent({ type, ...event }))) return;

    const name = actorId ? await this.nameOf(actorId) : 'CiroChat';
    await this.pushService.sendToUser(recipientId, {
      type,
      data: { actorId, reelId },
      render: (locale) => ({
        title: name ?? SOMEONE[locale],
        body: TEXT[type][locale],
      }),
      androidChannelId: ANDROID_CHANNEL,
    });
  }

  private async nameOf(userId: string): Promise<string | undefined> {
    const user = await this.userModel
      .findById(userId)
      .select('name')
      .lean()
      .exec();
    return user?.name;
  }

  /** Returns true if a new event row was written (i.e. this is not a repeat). */
  private async recordEvent(params: {
    type: NotificationEventType;
    actorId: string | null;
    recipientId: string;
    reelId?: string;
  }): Promise<boolean> {
    try {
      await this.eventModel.create({
        type: params.type,
        actorId: params.actorId ? new Types.ObjectId(params.actorId) : null,
        recipientId: new Types.ObjectId(params.recipientId),
        reelId: params.reelId ? new Types.ObjectId(params.reelId) : undefined,
      });
      return true;
    } catch {
      // Duplicate-key: an identical event already exists (dedup — R14).
      return false;
    }
  }
}
