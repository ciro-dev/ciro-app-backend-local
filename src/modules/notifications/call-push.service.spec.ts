import type { ApnsClient } from './apns.client';
import { CallPushService, type CallInvite } from './call-push.service';
import type { DevicePlatform, PushLocale } from './device-token.schema';
import type { DeviceTokensRepository } from './device-tokens.repository';
import type { PushService } from './push.service';

type Phone = { token: string; platform: DevicePlatform; locale?: PushLocale };

const ANDROID: Phone = { token: 'android', platform: 'fcm' };
const IPHONE: Phone = { token: 'iphone', platform: 'apns', locale: 'ar' };
const IPHONE_CALLS: Phone = { token: 'iphone-calls', platform: 'apns-voip' };
const WATCH: Phone = { token: 'watch', platform: 'apns-watch' };

const INVITE: CallInvite = {
  callId: 'call-1',
  callerId: '+966500000001',
  callerName: 'Anna',
  callerAvatarUrl: '/uploads/anna.jpg',
  isVideo: true,
  ringMs: 45_000,
};

/** Calls to a phone whose app is closed (P17). */
describe('CallPushService', () => {
  const push = {
    isReady: jest.fn(),
    isPushEnabled: jest.fn(),
    deliver: jest.fn(),
  };
  const apns = { canRingPhones: jest.fn(), sendCall: jest.fn() };
  const service = (...phones: Phone[]) =>
    new CallPushService(
      {
        getTokens: jest.fn().mockResolvedValue(phones),
      } as unknown as DeviceTokensRepository,
      push as unknown as PushService,
      apns as unknown as ApnsClient,
    );
  /** The Firebase tokens that got something. */
  const reachedByFirebase = () =>
    push.deliver.mock.calls.map(
      ([, message]) => (message as { token: string }).token,
    );

  beforeEach(() => {
    push.isReady.mockReset().mockReturnValue(true);
    push.isPushEnabled.mockReset().mockResolvedValue(true);
    push.deliver.mockReset().mockResolvedValue(true);
    apns.canRingPhones.mockReset().mockReturnValue(true);
    apns.sendCall.mockReset().mockResolvedValue('sent');
  });

  it('starts the Android app with data only, so that it shows its own call screen', async () => {
    await expect(service(ANDROID).ring('u1', INVITE)).resolves.toBe(true);
    expect(push.deliver).toHaveBeenCalledWith('call', {
      token: 'android',
      data: {
        type: 'call',
        callId: 'call-1',
        callerId: '+966500000001',
        callerName: 'Anna',
        callerAvatarUrl: '/uploads/anna.jpg',
        isVideo: 'true',
        ringMs: '45000',
      },
      android: { priority: 'high', ttl: 45_000 },
    });
  });

  it('starts the iPhone app through Apple, and sends no second push to it', async () => {
    await expect(
      service(IPHONE, IPHONE_CALLS).ring('u1', INVITE),
    ).resolves.toBe(true);
    expect(apns.sendCall).toHaveBeenCalledWith('iphone-calls', {
      aps: {},
      type: 'call',
      ...INVITE,
    });
    expect(push.deliver).not.toHaveBeenCalled();
  });

  it.each([
    ['has no call token', [IPHONE], true],
    ['cannot ring because the server has no Apple key', [IPHONE, IPHONE_CALLS], false], // prettier-ignore
  ])(
    'shows a notification on an iPhone that %s',
    async (_why, phones, hasKey) => {
      apns.canRingPhones.mockReturnValue(hasKey);
      await expect(service(...phones).ring('u1', INVITE)).resolves.toBe(true);
      expect(apns.sendCall).not.toHaveBeenCalled();
      expect(push.deliver).toHaveBeenCalledTimes(1);
      expect(push.deliver).toHaveBeenCalledWith(
        'call',
        expect.objectContaining({
          token: 'iphone',
          notification: { title: 'Anna', body: 'مكالمة واردة' },
        }),
      );
    },
  );

  it('never goes to the watch', async () => {
    await expect(service(WATCH).ring('u1', INVITE)).resolves.toBe(false);
    await expect(service(WATCH).canRing('u1')).resolves.toBe(false);
    expect(push.deliver).not.toHaveBeenCalled();
    expect(apns.sendCall).not.toHaveBeenCalled();
  });

  it('rings nothing when the user turned calls off', async () => {
    push.isPushEnabled.mockResolvedValue(false);
    const phones = service(ANDROID, IPHONE_CALLS);
    await expect(phones.canRing('u1')).resolves.toBe(false);
    await expect(phones.ring('u1', INVITE)).resolves.toBe(false);
    expect(push.isPushEnabled).toHaveBeenCalledWith('u1', 'calls');
    expect(push.deliver).not.toHaveBeenCalled();
    expect(apns.sendCall).not.toHaveBeenCalled();
  });

  it('says when no phone could be reached', async () => {
    push.deliver.mockResolvedValue(false);
    apns.sendCall.mockResolvedValue('unregistered');
    await expect(
      service(ANDROID, IPHONE_CALLS).ring('u1', INVITE),
    ).resolves.toBe(false);
  });

  it('without a Firebase key only iPhones ring', async () => {
    push.isReady.mockReturnValue(false);
    await expect(service(ANDROID).canRing('u1')).resolves.toBe(false);
    await expect(service(IPHONE_CALLS).canRing('u1')).resolves.toBe(true);
  });

  it('stops Android phones with a push, and never an iPhone', async () => {
    // iOS takes every push of this kind for a new call.
    await service(ANDROID, IPHONE, IPHONE_CALLS).stopRinging(
      'u1',
      'call-1',
      'caller_canceled',
    );
    expect(reachedByFirebase()).toEqual(['android']);
    expect(push.deliver).toHaveBeenCalledWith(
      'call end',
      expect.objectContaining({
        data: {
          type: 'callCancelled',
          callId: 'call-1',
          reason: 'caller_canceled',
        },
      }),
    );
    expect(apns.sendCall).not.toHaveBeenCalled();
  });
});
