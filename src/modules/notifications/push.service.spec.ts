import { Logger } from '@nestjs/common';
import { PushService, stringifyData } from './push.service';
import type { DeviceTokensRepository } from './device-tokens.repository';

const mockSend = jest.fn().mockResolvedValue('id');
jest.mock('firebase-admin/app', () => ({ getApps: () => [{}] }));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ send: mockSend }),
}));

describe('PushService.sendToUser (026, contracts/push-notifications.md)', () => {
  const send = mockSend;
  const repo = {
    getTokens: jest.fn().mockResolvedValue([
      { token: 'android-1', platform: 'fcm', locale: 'en' },
      { token: 'iphone-1', platform: 'apns', locale: 'ar' },
      { token: 'iphone-1-calls', platform: 'apns-voip', locale: 'ar' },
      { token: 'watch-1', platform: 'apns-watch', locale: 'ar' },
    ]),
  } as unknown as DeviceTokensRepository;
  const service = new PushService(repo);

  beforeEach(() => send.mockClear());

  it('renders per token locale, sends string-only data and the FCM shape; skips tokens that are not from Firebase', async () => {
    await service.sendToUser(
      'u1',
      {
        type: 'allowance.requestCreated',
        data: { childId: 'c1', rev: 45, requestId: undefined },
        render: (l) => ({ title: l, body: `body-${l}` }),
        apnsCategory: 'ALLOWANCE_REQUEST',
        threadId: 'allowance:c1',
      },
      { audience: 'phone' },
    );
    expect(send).toHaveBeenCalledTimes(2);
    const [android, iphone] = send.mock.calls.map((c) => c[0]);
    expect(android).toMatchObject({
      token: 'android-1',
      notification: { title: 'en', body: 'body-en' },
      data: { type: 'allowance.requestCreated', childId: 'c1', rev: '45' },
      android: {
        notification: { channelId: 'allowance', tag: 'allowance:c1' },
      },
    });
    expect(android.data).not.toHaveProperty('requestId');
    expect(iphone).toMatchObject({
      token: 'iphone-1',
      notification: { title: 'ar' },
      apns: {
        payload: {
          aps: {
            category: 'ALLOWANCE_REQUEST',
            'thread-id': 'allowance:c1',
            sound: 'default',
          },
        },
      },
    });
  });

  it('audience watch sends no visible notifications', async () => {
    await service.sendToUser(
      'u1',
      { type: 't', render: () => ({ title: 'a', body: 'b' }) },
      { audience: 'watch' },
    );
    expect(send).not.toHaveBeenCalled();
  });

  describe('watch background pushes (026, R9)', () => {
    const watchTokens = [
      { token: 'iphone-1', platform: 'apns', locale: 'ar' },
      { token: 'watch-1', platform: 'apns-watch', locale: 'ar' },
    ];
    const makeService = () => {
      const apns = { sendBackground: jest.fn().mockResolvedValue('sent') };
      const tokenRepo = {
        getTokens: jest.fn().mockResolvedValue(watchTokens),
      } as unknown as DeviceTokensRepository;
      return { service: new PushService(tokenRepo, apns as never), apns };
    };

    it('sendWatchRefresh sends the background payload to apns-watch tokens only', async () => {
      const { service, apns } = makeService();
      await service.sendWatchRefresh('c1', 45, { now: 1_000_000 });
      expect(apns.sendBackground).toHaveBeenCalledTimes(1);
      expect(apns.sendBackground).toHaveBeenCalledWith('watch-1', {
        aps: { 'content-available': 1 },
        type: 'allowance.changed',
        childId: 'c1',
        rev: '45',
      });
    });

    it('debounces to one push per child per 2 s window', async () => {
      const { service, apns } = makeService();
      await service.sendWatchRefresh('c1', 1, { now: 1_000_000 });
      await service.sendWatchRefresh('c1', 2, { now: 1_000_000 + 1999 });
      expect(apns.sendBackground).toHaveBeenCalledTimes(1);
      await service.sendWatchRefresh('c1', 3, { now: 1_000_000 + 2000 });
      expect(apns.sendBackground).toHaveBeenCalledTimes(2);
      await service.sendWatchRefresh('c2', 1, { now: 1_000_000 + 2001 });
      expect(apns.sendBackground).toHaveBeenCalledTimes(3);
    });

    it('force bypasses the debounce (the final push on unlink)', async () => {
      const { service, apns } = makeService();
      await service.sendWatchRefresh('c1', 1, { now: 1_000_000 });
      await service.sendWatchRefresh('c1', 2, { now: 1_000_100, force: true });
      expect(apns.sendBackground).toHaveBeenCalledTimes(2);
    });

    it('sendToUser never sends a visible alert to the watch; audience all adds the background refresh', async () => {
      const { service, apns } = makeService();
      send.mockClear();
      await service.sendToUser(
        'u',
        {
          type: 't',
          data: { childId: 'c1' },
          render: () => ({ title: 'a', body: 'b' }),
        },
        { audience: 'all' },
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].token).toBe('iphone-1');
      expect(apns.sendBackground).toHaveBeenCalledTimes(1);
      await service.sendToUser(
        'u',
        { type: 't', render: () => ({ title: 'a', body: 'b' }) },
        { audience: 'phone' },
      );
      expect(apns.sendBackground).toHaveBeenCalledTimes(1);
    });
  });

  describe('notifyOfflineUser (chat message push)', () => {
    const chatRepo = {
      getTokens: jest
        .fn()
        .mockResolvedValue([{ token: 'android-1', platform: 'fcm' }]),
    } as unknown as DeviceTokensRepository;
    const chatPush = new PushService(chatRepo);

    it('carries the room and message ids the app needs to acknowledge delivery', async () => {
      send.mockClear();
      await chatPush.notifyOfflineUser('u1', {
        content: 'hi',
        senderName: '+1',
        roomId: 'r1',
        clientMessageId: 'c1',
      });

      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          token: 'android-1',
          notification: { title: '+1', body: 'hi' },
          data: { roomId: 'r1', chatRoomId: 'r1', clientMessageId: 'c1' },
        }),
      );
    });

    it('wakes the app so its background handler can acknowledge delivery', async () => {
      send.mockClear();
      await chatPush.notifyOfflineUser('u1', {
        content: 'hi',
        senderName: 'Alice',
        roomId: 'r1',
        clientMessageId: 'c1',
      });

      const [sent] = send.mock.calls[0] as [Record<string, unknown>];
      expect(sent).toMatchObject({
        notification: { title: 'Alice' },
        apns: {
          headers: { 'apns-priority': '10' },
          payload: {
            aps: { contentAvailable: true, sound: 'default', threadId: 'r1' },
          },
        },
        android: {
          priority: 'high',
          notification: { channelId: 'ciro_chat_messages' },
        },
      });
    });

    it('skips watch tokens, which are not FCM tokens', async () => {
      send.mockClear();
      const mixed = new PushService({
        getTokens: jest.fn().mockResolvedValue([
          { token: 'watch-1', platform: 'apns-watch' },
          { token: 'phone-1', platform: 'apns' },
        ]),
      } as unknown as DeviceTokensRepository);

      await mixed.notifyOfflineUser('u1', { content: 'hi', roomId: 'r1' });

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ token: 'phone-1' }),
      );
    });

    it('keeps sending to the other devices when one send fails', async () => {
      send.mockClear();
      send.mockRejectedValueOnce(new Error('unregistered'));
      const two = new PushService({
        getTokens: jest.fn().mockResolvedValue([
          { token: 'stale', platform: 'fcm' },
          { token: 'live', platform: 'fcm' },
        ]),
      } as unknown as DeviceTokensRepository);

      await expect(
        two.notifyOfflineUser('u1', { content: 'hi', roomId: 'r1' }),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['messaging/registration-token-not-registered', true],
      ['messaging/internal-error', false],
    ])('after %s forgets the token: %s', async (code, forgets) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const deleteToken = jest.fn().mockResolvedValue(undefined);
      send.mockRejectedValueOnce(
        Object.assign(new Error('Requested entity was not found.'), { code }),
      );
      const push = new PushService({
        getTokens: jest
          .fn()
          .mockResolvedValue([{ token: 'secret-token', platform: 'fcm' }]),
        deleteToken,
      } as unknown as DeviceTokensRepository);

      await push.notifyOfflineUser('u1', { content: 'hi', roomId: 'r1' });

      const lines = JSON.stringify(warn.mock.calls);
      warn.mockRestore();
      expect(deleteToken.mock.calls).toEqual(forgets ? [['secret-token']] : []);
      expect(lines).toContain('Requested entity was not found.');
      expect(lines).not.toContain('secret-token');
    });

    it('leaves clientMessageId out when it is unknown (FCM data is strings only)', async () => {
      send.mockClear();
      await chatPush.notifyOfflineUser('u1', { content: '', roomId: 'r1' });

      const [sent] = send.mock.calls[0] as [{ data: Record<string, string> }];
      expect(sent).toMatchObject({
        notification: { title: 'New message', body: 'You have a new message' },
        data: { roomId: 'r1', chatRoomId: 'r1' },
      });
      expect(sent.data).not.toHaveProperty('clientMessageId');
    });
  });

  describe('notification settings (/users/me/notification-settings)', () => {
    const tokens = [
      { token: 'phone-1', platform: 'fcm', locale: 'en' },
      { token: 'watch-1', platform: 'apns-watch', locale: 'en' },
    ];
    const makeGated = (enabled: Record<string, boolean>) => {
      const apns = { sendBackground: jest.fn().mockResolvedValue('sent') };
      const reader = {
        pushEnabled: jest.fn((_userId: string, category: string) =>
          Promise.resolve(enabled[category] !== false),
        ),
      };
      const service = new PushService(
        {
          getTokens: jest.fn().mockResolvedValue(tokens),
        } as unknown as DeviceTokensRepository,
        apns as never,
        reader as never,
      );
      return { service, apns, reader };
    };
    const message = {
      type: 't',
      data: { childId: 'c1' },
      render: () => ({ title: 'a', body: 'b' }),
    };

    beforeEach(() => send.mockClear());

    it('sendToUser checks the `app` switch by default and skips the phone when it is off', async () => {
      const { service, reader } = makeGated({ app: false });
      await service.sendToUser('u1', message, { audience: 'phone' });
      expect(reader.pushEnabled).toHaveBeenCalledWith('u1', 'app');
      expect(send).not.toHaveBeenCalled();
    });

    it('sendToUser uses the category it is given', async () => {
      const { service, reader } = makeGated({ app: false });
      await service.sendToUser('u1', message, {
        audience: 'phone',
        category: 'messages',
      });
      expect(reader.pushEnabled).toHaveBeenCalledWith('u1', 'messages');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('never gates the watch background refresh', async () => {
      const { service, apns } = makeGated({ app: false });
      await service.sendToUser('u1', message, { audience: 'all' });
      expect(send).not.toHaveBeenCalled();
      expect(apns.sendBackground).toHaveBeenCalledTimes(1);
    });

    it('notifyOfflineUser sends nothing when `messages` is off', async () => {
      const { service, reader } = makeGated({ messages: false });
      await service.notifyOfflineUser('u1', { content: 'hi', roomId: 'r1' });
      expect(reader.pushEnabled).toHaveBeenCalledWith('u1', 'messages');
      expect(send).not.toHaveBeenCalled();
    });

    it('notifyStatusReaction sends nothing when `status` is off', async () => {
      const { service } = makeGated({ status: false });
      await service.notifyStatusReaction('u1', {
        reactorName: 'A',
        statusId: 's1',
      });
      expect(send).not.toHaveBeenCalled();
    });

    it('notifyStatusReaction sends to phones only when `status` is on', async () => {
      const { service } = makeGated({});
      await service.notifyStatusReaction('u1', {
        reactorName: 'A',
        statusId: 's1',
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          token: 'phone-1',
          notification: { title: 'A', body: 'loved your status' },
          data: { type: 'statusReaction', statusId: 's1' },
        }),
      );
    });
  });

  it('stringifyData drops null/undefined and stringifies values', () => {
    expect(stringifyData('x', { a: 1, b: null, c: true })).toEqual({
      type: 'x',
      a: '1',
      c: 'true',
    });
  });
});
