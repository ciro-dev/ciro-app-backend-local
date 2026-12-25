import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { ChatModule } from '../src/modules/chat/chat.module';
import {
  ChatRoom,
  ChatRoomDocument,
  ChatRoomType,
} from '../src/modules/chat/schemas/chat-room.schema';
import {
  Message,
  MessageDocument,
} from '../src/modules/chat/schemas/message.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import { VideoModule } from '../src/modules/video/video.module';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, settle, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/**
 * Release review item S5: a logged-in stranger must not enter, read, disturb
 * or call into a chat they are not in. Real sockets, database and Redis.
 */
describe('Room access (e2e)', () => {
  let t: TestApp;
  let rooms: Model<ChatRoomDocument>;
  let messages: Model<MessageDocument>;
  let anna: TestUser;
  let badr: TestUser;
  let stranger: TestUser;
  let privateRoomId: string;
  let groupId: string;
  let annaSocket: TestSocket;
  let badrSocket: TestSocket;
  let strangerSocket: TestSocket;

  const participants = (...users: TestUser[]) =>
    users.map((user) => new Types.ObjectId(user.id));

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        ChatModule,
        VideoModule,
      ],
      env: {
        LIVEKIT_API_KEY: 'e2e-key',
        LIVEKIT_API_SECRET: 'e2e-livekit-secret-of-32-characters',
        LIVEKIT_WS_URL: 'ws://127.0.0.1:1',
      },
    });
    rooms = t.app.get(getModelToken(ChatRoom.name));
    messages = t.app.get(getModelToken(Message.name));
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    anna = await createUser(t.app, 'Anna');
    badr = await createUser(t.app, 'Badr');
    stranger = await createUser(t.app, 'Stranger');
    const room = await rooms.create({
      type: ChatRoomType.PRIVATE,
      participants: participants(anna, badr),
    });
    privateRoomId = room._id.toString();
    const group = await rooms.create({
      type: ChatRoomType.GROUP,
      name: 'Family',
      participants: participants(anna, badr),
      admins: [anna.phoneNumber],
    });
    groupId = group._id.toString();
    annaSocket = await connectSocket(t.app, anna.token);
    badrSocket = await connectSocket(t.app, badr.token);
    strangerSocket = await connectSocket(t.app, stranger.token);
  });

  afterEach(() => {
    for (const s of [annaSocket, badrSocket, strangerSocket]) s?.close();
  });

  const say = (from: TestSocket, chatRoomId: string, content: string) =>
    from.socket.emit('sendMessage', {
      chatRoomId,
      content,
      clientMessageId: new Types.ObjectId().toString(),
    });

  it('a stranger cannot join a chat and hears nothing from it', async () => {
    strangerSocket.socket.emit('joinRoom', { roomId: privateRoomId });
    await strangerSocket.next('joinRoomDenied');

    say(annaSocket, privateRoomId, 'only for Badr');
    await badrSocket.next('newMessage');
    await settle();

    expect(strangerSocket.received('joinedRoom')).toEqual([]);
    expect(strangerSocket.received('newMessage')).toEqual([]);
  });

  it('a member can join their own chat', async () => {
    annaSocket.socket.emit('joinRoom', { roomId: privateRoomId });
    await expect(annaSocket.next('joinedRoom')).resolves.toBe(privateRoomId);
  });

  it("a stranger cannot listen on another person's private channel", async () => {
    strangerSocket.socket.emit('joinRoom', { roomId: `user:${badr.id}` });
    await strangerSocket.next('joinRoomDenied');

    annaSocket.socket.emit('requestCall', {
      targetUserId: badr.phoneNumber,
      isVideo: false,
    });
    await badrSocket.next('incomingCall');
    await settle();

    expect(strangerSocket.received('incomingCall')).toEqual([]);
  });

  it.each([{ $ne: null }, ['user:x'], 7, null])(
    'a room name that is not text is refused: %j',
    async (roomId) => {
      strangerSocket.socket.emit('joinRoom', { roomId });
      await strangerSocket.next('joinRoomDenied');
      expect(strangerSocket.received('joinedRoom')).toEqual([]);
    },
  );

  it('a stranger cannot write into a chat', async () => {
    say(strangerSocket, privateRoomId, 'spam');
    await strangerSocket.next('messageFailed');
    await settle();

    expect(strangerSocket.received('messageSent')).toEqual([]);
    expect(badrSocket.received('newMessage')).toEqual([]);
    expect(await messages.countDocuments({ content: 'spam' })).toBe(0);
  });

  it('a stranger gets no call token for a 1-to-1 or a group call', async () => {
    const join = (user: TestUser, roomId: string) =>
      request(t.app.getHttpServer())
        .post(`/video/room/${roomId}/join`)
        .set(user.auth);
    const callRoom = `call_${anna.id}_${badr.id}`;

    await join(stranger, callRoom).expect(403);
    await join(stranger, groupId).expect(403);
    await join(stranger, 'call_everyone').expect(403);
    await join(badr, callRoom).expect(201);
    await join(badr, groupId).expect(201);
  });

  it('a stranger cannot enter a running group call', async () => {
    annaSocket.socket.emit('requestGroupCall', {
      chatRoomId: groupId,
      isVideo: false,
    });
    await badrSocket.next('incomingGroupCall');

    strangerSocket.socket.emit('acceptGroupCall', { chatRoomId: groupId });
    await expect(strangerSocket.next('callError')).resolves.toEqual({
      reason: 'not_a_participant',
    });
    expect(strangerSocket.received('callAccepted')).toEqual([]);

    badrSocket.socket.emit('acceptGroupCall', { chatRoomId: groupId });
    await badrSocket.next('callAccepted');
  });

  it('a stranger cannot fake typing, recording or screen sharing', async () => {
    annaSocket.socket.emit('requestGroupCall', {
      chatRoomId: groupId,
      isVideo: false,
    });
    await annaSocket.next('callAccepted');

    strangerSocket.socket.emit('typing', { roomId: groupId, isTyping: true });
    strangerSocket.socket.emit('groupCallRecordingStateChanged', {
      chatRoomId: groupId,
      isRecording: true,
    });
    strangerSocket.socket.emit('screenShareStateChanged', {
      chatRoomId: groupId,
      userId: badr.id,
      userName: 'Badr',
      isSharing: true,
      withAudio: false,
    });
    await settle();

    for (const event of [
      'userTyping',
      'groupCallRecordingStateChanged',
      'screenShareStateChanged',
    ]) {
      expect(annaSocket.received(event)).toEqual([]);
      expect(badrSocket.received(event)).toEqual([]);
    }
  });

  it('a member who shares their screen is named by their own id', async () => {
    badrSocket.socket.emit('screenShareStateChanged', {
      chatRoomId: groupId,
      userId: anna.id,
      userName: 'Badr',
      isSharing: true,
      withAudio: false,
    });

    await expect(
      annaSocket.next('screenShareStateChanged'),
    ).resolves.toMatchObject({ userId: badr.id, isSharing: true });
  });

  it('someone removed from a group stops receiving its messages at once', async () => {
    await request(t.app.getHttpServer())
      .post(`/chat/group/${groupId}/remove`)
      .set(anna.auth)
      .send({ phoneNumberToRemove: badr.phoneNumber })
      .expect(200);

    annaSocket.socket.emit('sendMessage', {
      chatRoomId: groupId,
      content: 'after the removal',
      clientMessageId: 'after-removal',
    });
    await annaSocket.next('messageSent');
    say(badrSocket, groupId, 'let me back in');
    await badrSocket.next('messageFailed');
    await settle();

    expect(badrSocket.received('newMessage')).toEqual([]);
    expect(annaSocket.received('newMessage')).toEqual([]);
  });

  it('a stranger cannot write "left the group" into a group', async () => {
    await request(t.app.getHttpServer())
      .post(`/chat/group/${groupId}/leave`)
      .set(stranger.auth)
      .expect(403);

    expect(await messages.countDocuments({ chatRoomId: groupId })).toBe(0);
  });
});
