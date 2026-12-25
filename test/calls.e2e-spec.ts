import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Model } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { CHAT_CONFIG } from '../src/modules/chat/chat.config';
import { ChatModule } from '../src/modules/chat/chat.module';
import { ApnsClient } from '../src/modules/notifications/apns.client';
import type { DevicePlatform } from '../src/modules/notifications/device-token.schema';
import { DeviceTokensRepository } from '../src/modules/notifications/device-tokens.repository';
import { PushService } from '../src/modules/notifications/push.service';
import { RedisModule } from '../src/modules/redis/redis.module';
import { StatusModule } from '../src/modules/status/status.module';
import {
  PrivacyAudience,
  User,
  UserDocument,
} from '../src/modules/users/schemas/user.schema';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, settle, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

type Data = Record<string, string>;

/**
 * 1-to-1 calls to a phone whose app is closed (P17). Real sockets, database
 * and Redis. Only Firebase and Apple are replaced: `toAndroid` and `toIphone`
 * hold what they would have got.
 *
 * Anna always calls Badr.
 */
describe('Calls (e2e)', () => {
  let t: TestApp;
  let users: Model<UserDocument>;
  let anna: TestUser;
  let badr: TestUser;
  let sockets: TestSocket[];
  let toAndroid: { token: string; data: Data }[];
  let toIphone: { token: string; data: Data }[];

  const connect = async (user: TestUser) => {
    const socket = await connectSocket(t.app, user.token);
    sockets.push(socket);
    return socket;
  };
  const registerPhone = (
    user: TestUser,
    token: string,
    platform: DevicePlatform,
  ) => t.app.get(DeviceTokensRepository).upsertToken(user.id, token, platform);
  const call = (from: TestSocket, to: TestUser) =>
    from.socket.emit('requestCall', {
      targetUserId: to.phoneNumber,
      isVideo: false,
    });
  const ringFor = (ms: number) =>
    jest.replaceProperty(CHAT_CONFIG, 'CALL_RING_MS', ms as never);

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        ChatModule,
        StatusModule,
      ],
      env: {
        LIVEKIT_API_KEY: 'e2e-key',
        LIVEKIT_API_SECRET: 'e2e-livekit-secret-of-32-characters',
        LIVEKIT_WS_URL: 'ws://127.0.0.1:1',
      },
    });
    users = t.app.get(getModelToken(User.name));
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    sockets = [];
    toAndroid = [];
    toIphone = [];
    const push = t.app.get(PushService);
    const apns = t.app.get(ApnsClient);
    jest.spyOn(push, 'isReady').mockReturnValue(true);
    jest.spyOn(push, 'deliver').mockImplementation((_kind, message) => {
      const { token, data } = message as { token: string; data: Data };
      toAndroid.push({ token, data });
      return Promise.resolve(true);
    });
    jest.spyOn(apns, 'canRingPhones').mockReturnValue(true);
    jest.spyOn(apns, 'sendCall').mockImplementation((token, payload) => {
      toIphone.push({ token, data: payload as Data });
      return Promise.resolve('sent');
    });
    anna = await createUser(t.app, 'Anna');
    badr = await createUser(t.app, 'Badr');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const s of sockets) s.close();
    await settle();
  });

  it('rings closed apps, and the app that the push starts can answer', async () => {
    await registerPhone(badr, 'android', 'fcm');
    await registerPhone(badr, 'iphone-calls', 'apns-voip');
    const annaSocket = await connect(anna);

    call(annaSocket, badr);
    await settle();
    const [{ data }] = toAndroid;
    expect(data).toMatchObject({
      type: 'call',
      callerId: anna.phoneNumber,
      callerName: 'Anna',
    });
    expect(toIphone).toEqual([
      { token: 'iphone-calls', data: expect.objectContaining({ callId: data.callId }) }, // prettier-ignore
    ]);

    // The push started the app: its socket hears of the same call.
    const badrSocket = await connect(badr);
    const [invite] = badrSocket.received('incomingCall') as Data[];
    expect(invite).toMatchObject({
      callId: data.callId,
      callerId: anna.phoneNumber,
    });
    expect(Number(invite.ringMs)).toBeLessThan(Number(data.ringMs));

    badrSocket.socket.emit('acceptCall', { callerId: anna.phoneNumber });
    const [forAnna, forBadr] = await Promise.all([
      annaSocket.next('callAccepted'),
      badrSocket.next('callAccepted'),
    ]);
    expect(forAnna.roomName).toBe(`call_${anna.id}_${badr.id}`);
    expect(forBadr.roomName).toBe(forAnna.roomName);
    expect(annaSocket.received('callError')).toEqual([]);

    // Badr's other phones stop. An iPhone never gets a second push for a call.
    await settle();
    expect(toAndroid.slice(1).map((p) => p.data)).toEqual([
      {
        type: 'callCancelled',
        callId: data.callId,
        reason: 'answered_elsewhere',
      },
    ]);
    expect(toIphone).toHaveLength(1);
  });

  it('stops when the caller hangs up, also for an app that starts too late', async () => {
    await registerPhone(badr, 'android', 'fcm');
    await registerPhone(badr, 'iphone-calls', 'apns-voip');
    const annaSocket = await connect(anna);
    call(annaSocket, badr);
    await settle();
    annaSocket.socket.emit('endCall');
    await settle();

    expect(toAndroid.map((p) => p.data.type)).toEqual([
      'call',
      'callCancelled',
    ]);
    expect(toIphone).toHaveLength(1);
    const badrSocket = await connect(badr);
    expect(badrSocket.received('incomingCall')).toEqual([]);
    badrSocket.socket.emit('acceptCall', { callerId: anna.phoneNumber });
    await expect(badrSocket.next('callEnded')).resolves.toEqual({
      reason: 'caller_canceled',
    });
  });

  it('a phone with a closed app can decline, but only its own call', async () => {
    await registerPhone(badr, 'android', 'fcm');
    const annaSocket = await connect(anna);
    const stranger = await createUser(t.app, 'Stranger');
    call(annaSocket, badr);
    await settle();
    const { callId } = toAndroid[0].data;
    const decline = (user: TestUser, body: object) =>
      request(t.app.getHttpServer())
        .post('/chat/calls/decline')
        .set('Authorization', `Bearer ${user.token}`)
        .send(body);

    await decline(badr, { callId: 'something' }).expect(400);
    const refused = await decline(stranger, { callId }).expect(200);
    expect(refused.body.data).toEqual({ declined: false });
    expect(annaSocket.received('callRejected')).toEqual([]);

    const declined = await decline(badr, { callId }).expect(200);
    expect(declined.body.data).toEqual({ declined: true });
    await settle();
    expect(annaSocket.received('callRejected')).toEqual([
      { receiverId: badr.id },
    ]);
    expect(toAndroid.at(-1)?.data).toEqual({
      type: 'callCancelled',
      callId,
      reason: 'declined_elsewhere',
    });
    const again = await decline(badr, { callId }).expect(200);
    expect(again.body.data).toEqual({ declined: false });
  });

  it('stops when the app of the caller disappears', async () => {
    await registerPhone(badr, 'android', 'fcm');
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    call(annaSocket, badr);
    const { callId } = await badrSocket.next('incomingCall');
    annaSocket.close();

    const reason = 'caller_disconnected';
    await expect(badrSocket.next('callEnded')).resolves.toEqual({
      callId,
      reason,
    });
    await settle();
    expect(toAndroid.at(-1)?.data).toEqual({
      type: 'callCancelled',
      callId,
      reason,
    });
  });

  it('ends for both when nobody answers', async () => {
    ringFor(400);
    await registerPhone(badr, 'android', 'fcm');
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    call(annaSocket, badr);
    const { callId } = await badrSocket.next('incomingCall');

    const ended = { callId, reason: 'no_answer' };
    await expect(annaSocket.next('callEnded')).resolves.toEqual(ended);
    await expect(badrSocket.next('callEnded')).resolves.toEqual(ended);
    await settle();
    expect(toAndroid.at(-1)?.data).toEqual({ type: 'callCancelled', ...ended });
  });

  it('after a block it rings only for the caller, as with anybody who does not answer', async () => {
    ringFor(400);
    await registerPhone(badr, 'android', 'fcm');
    await registerPhone(badr, 'iphone-calls', 'apns-voip');
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    await request(t.app.getHttpServer())
      .post(`/chat/block/${anna.id}`)
      .set(badr.auth)
      .expect(200);

    call(annaSocket, badr);
    await expect(annaSocket.next('callEnded')).resolves.toMatchObject({
      reason: 'no_answer',
    });
    expect(annaSocket.received('callError')).toEqual([]);
    // Neither while it rang, nor for an app that opened meanwhile.
    call(annaSocket, badr);
    const second = await connect(badr);
    await settle();
    expect(badrSocket.received('incomingCall')).toEqual([]);
    expect(badrSocket.received('callEnded')).toEqual([]);
    expect(second.received('incomingCall')).toEqual([]);
    expect(toAndroid).toEqual([]);
    expect(toIphone).toEqual([]);
  });

  it('a closed app does not ring when the user turned calls off', async () => {
    await registerPhone(badr, 'android', 'fcm');
    await users.updateOne(
      { _id: badr.id },
      { 'notificationSettings.calls': false },
    );
    const annaSocket = await connect(anna);
    call(annaSocket, badr);
    await expect(annaSocket.next('callError')).resolves.toEqual({
      reason: 'target_offline',
    });
    expect(toAndroid).toEqual([]);
  });

  it('a third person hears that the line is busy', async () => {
    const [cem, annaSocket, badrSocket] = [
      await createUser(t.app, 'Cem'),
      await connect(anna),
      await connect(badr),
    ];
    const cemSocket = await connect(cem);
    const busy = async (to: TestUser) => {
      call(cemSocket, to);
      await settle();
      return cemSocket.received('callError').at(-1);
    };

    call(annaSocket, badr);
    await badrSocket.next('incomingCall');
    // While it rings, for the one who calls and for the one who is called.
    await expect(busy(badr)).resolves.toEqual({ reason: 'target_busy' });
    await expect(busy(anna)).resolves.toEqual({ reason: 'target_busy' });

    badrSocket.socket.emit('acceptCall', { callerId: anna.phoneNumber });
    await annaSocket.next('callAccepted');
    await expect(busy(badr)).resolves.toEqual({ reason: 'target_busy' });
    expect(badrSocket.received('incomingCall')).toHaveLength(1);

    annaSocket.socket.emit('endCall');
    await badrSocket.next('callEnded');
    call(cemSocket, badr);
    await settle();
    expect(badrSocket.received('incomingCall')).toHaveLength(2);
  });

  it('refuses calls without end', async () => {
    await registerPhone(badr, 'android', 'fcm');
    const annaSocket = await connect(anna);
    for (let i = 0; i <= CHAT_CONFIG.CALLS_PER_MINUTE; i++) {
      call(annaSocket, badr);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    await expect(annaSocket.next('callError')).resolves.toEqual({
      reason: 'too_many_calls',
    });
    const rung = toAndroid.filter((p) => p.data.type === 'call');
    expect(rung).toHaveLength(CHAT_CONFIG.CALLS_PER_MINUTE);
  });

  it('shows the photo of the caller only to those who may see it', async () => {
    const setPrivacy = (profilePhoto: PrivacyAudience) =>
      users.updateOne(
        { _id: anna.id },
        {
          avatarUrl: '/uploads/anna.jpg',
          'privacy.profilePhoto': profilePhoto,
        },
      );
    const badrSocket = await connect(badr);
    const annaSocket = await connect(anna);
    const photo = async () => {
      call(annaSocket, badr);
      await settle();
      annaSocket.socket.emit('endCall');
      await settle();
      const invite = badrSocket.received('incomingCall').at(-1) as Data;
      return invite.callerAvatarUrl;
    };

    await setPrivacy(PrivacyAudience.EVERYONE);
    await expect(photo()).resolves.toBe('/uploads/anna.jpg');
    await setPrivacy(PrivacyAudience.NOBODY);
    await expect(photo()).resolves.toBe('');
  });
});
