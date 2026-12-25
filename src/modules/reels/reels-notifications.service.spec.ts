import type { PushMessage } from '../notifications/push.service';
import { ReelsNotificationsService } from './reels-notifications.service';
import { NotificationEventType } from './schemas/notification-event.schema';

/** FR-054: no self-events, and no second push for a repeated action. */
describe('ReelsNotificationsService', () => {
  let eventModel: { create: jest.Mock };
  let actor: { name?: string } | null;
  let pushService: { sendToUser: jest.Mock };
  let service: ReelsNotificationsService;

  const actorId = '65f1a2b3c4d5e6f7a8b9c0d1';
  const recipientId = '65f1a2b3c4d5e6f7a8b9c0d2';
  const reelId = '65f1a2b3c4d5e6f7a8b9c0e1';

  beforeEach(() => {
    eventModel = { create: jest.fn().mockResolvedValue({}) };
    actor = { name: 'Actor' };
    const userModel = {
      findById: () => ({
        select: () => ({
          lean: () => ({ exec: () => Promise.resolve(actor) }),
        }),
      }),
    };
    pushService = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    service = new ReelsNotificationsService(
      eventModel as never,
      userModel as never,
      pushService as never,
    );
  });

  /** The pushes that were sent, with the text in both languages. */
  const pushes = () =>
    (pushService.sendToUser.mock.calls as [string, PushMessage][]).map(
      ([to, { type, data, render }]) => ({
        to,
        type,
        data,
        en: render('en'),
        ar: render('ar'),
      }),
    );

  it('tells the followed person in the language of the phone', async () => {
    await service.notifyNewFollower({ actorId, recipientId });

    expect(eventModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: NotificationEventType.NEW_FOLLOWER }),
    );
    expect(pushes()).toEqual([
      {
        to: recipientId,
        type: 'newFollower',
        data: { actorId, reelId: undefined },
        en: { title: 'Actor', body: 'started following you' },
        ar: { title: 'Actor', body: 'بدأ بمتابعتك' },
      },
    ]);
  });

  // The raw keys of the texts, such as notif_new_like, reached the phones.
  it('has a text in both languages for every kind of event', async () => {
    actor = null;
    await service.notifyNewFollower({ actorId, recipientId });
    await service.notifyReelLike({ actorId, recipientId, reelId });
    await service.notifyMentions({
      actorId,
      reelId,
      mentions: [{ userId: recipientId, ciroId: 'other' }],
    });
    await service.notifyReelRejected({ recipientId, reelId });

    expect(pushes().map((push) => push.type)).toEqual(
      Object.values(NotificationEventType),
    );
    for (const { en, ar } of pushes()) {
      expect(`${en.title} ${en.body}`).toMatch(/^[A-Za-z ]+$/);
      expect(ar.body).toMatch(/^[\u0600-\u06ff ]+$/);
      expect(ar.title).toMatch(/^([\u0600-\u06ff]+|CiroChat)$/);
    }
  });

  it('never notifies on a self-action (like your own reel)', async () => {
    await service.notifyReelLike({
      actorId: recipientId,
      recipientId,
      reelId,
    });

    expect(eventModel.create).not.toHaveBeenCalled();
    expect(pushes()).toEqual([]);
  });

  it('sends no push when the event already exists (duplicate-key dedup)', async () => {
    eventModel.create.mockRejectedValue(
      Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
    );

    await service.notifyReelLike({ actorId, recipientId, reelId });

    expect(eventModel.create).toHaveBeenCalledTimes(1);
    expect(pushes()).toEqual([]);
  });

  it('notifyMentions skips self-mentions and notifies only resolved others', async () => {
    await service.notifyMentions({
      actorId,
      reelId,
      mentions: [
        { userId: actorId, ciroId: 'self' },
        { userId: recipientId, ciroId: 'other' },
      ],
    });

    expect(eventModel.create).toHaveBeenCalledTimes(1);
    expect(pushes()).toEqual([
      expect.objectContaining({
        to: recipientId,
        type: 'reelMention',
        data: { actorId, reelId },
      }),
    ]);
  });
});
