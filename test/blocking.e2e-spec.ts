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
import { StatusModule } from '../src/modules/status/status.module';
import {
  Status,
  StatusContentType,
  StatusDocument,
  StatusPrivacy,
} from '../src/modules/status/schemas/status.schema';
import {
  PrivacyAudience,
  User,
  UserDocument,
} from '../src/modules/users/schemas/user.schema';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, settle, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/**
 * Release review item S6: after a block, neither person can write to, call,
 * add or watch the other. Real sockets, database and Redis.
 *
 * Every test runs twice: Anna blocks Badr, and Badr blocks Anna. Anna is
 * always the one who tries to reach Badr.
 */
describe.each(['Anna', 'Badr'])('Blocking (e2e), %s blocks', (blocker) => {
  let t: TestApp;
  let users: Model<UserDocument>;
  let rooms: Model<ChatRoomDocument>;
  let messages: Model<MessageDocument>;
  let statuses: Model<StatusDocument>;
  let anna: TestUser;
  let badr: TestUser;
  let chatId: string;
  let sockets: TestSocket[];

  const http = () => request(t.app.getHttpServer());
  const connect = async (user: TestUser) => {
    const socket = await connectSocket(t.app, user.token);
    sockets.push(socket);
    return socket;
  };
  const [by, target] = [
    () => (blocker === 'Anna' ? anna : badr),
    () => (blocker === 'Anna' ? badr : anna),
  ];
  const block = () =>
    http().post(`/chat/block/${target().id}`).set(by().auth).expect(200);
  const unblock = () =>
    http().delete(`/chat/block/${target().id}`).set(by().auth).expect(200);
  const send = (from: TestSocket, clientMessageId: string) =>
    from.socket.emit('sendMessage', {
      chatRoomId: chatId,
      content: 'hello',
      clientMessageId,
    });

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
    rooms = t.app.get(getModelToken(ChatRoom.name));
    messages = t.app.get(getModelToken(Message.name));
    statuses = t.app.get(getModelToken(Status.name));
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    sockets = [];
    anna = await createUser(t.app, 'Anna');
    badr = await createUser(t.app, 'Badr');
    // Mutual contacts, so each may see the other's statuses and presence.
    await users.updateOne(
      { _id: anna.id },
      { syncedContacts: [badr.phoneNumber] },
    );
    await users.updateOne(
      { _id: badr.id },
      { syncedContacts: [anna.phoneNumber] },
    );
    const room = await rooms.create({
      type: ChatRoomType.PRIVATE,
      participants: [anna, badr].map((u) => new Types.ObjectId(u.id)),
    });
    chatId = room._id.toString();
  });

  afterEach(() => {
    for (const s of sockets) s.close();
  });

  it('stops messages, and unblocking allows them again', async () => {
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    await block();

    send(annaSocket, `${chatId}-1`);
    await expect(annaSocket.next('messageFailed')).resolves.toEqual({
      clientMessageId: `${chatId}-1`,
      chatRoomId: chatId,
      reason: 'not_allowed',
    });
    await settle();
    expect(annaSocket.received('messageSent')).toEqual([]);
    expect(badrSocket.received('newMessage')).toEqual([]);
    expect(await messages.countDocuments({ chatRoomId: chatId })).toBe(0);

    await unblock();
    send(annaSocket, `${chatId}-2`);
    await badrSocket.next('newMessage');
  });

  it('lists the blocked person by name, only for the one who blocked', async () => {
    const people = async (user: TestUser) =>
      (await http().get('/chat/blocked-people').set(user.auth).expect(200)).body
        .data as unknown;
    await block();

    expect(await people(by())).toEqual([
      { id: target().id, name: target().name, ciroId: expect.any(String) },
    ]);
    expect(await people(target())).toEqual([]);

    await unblock();
    expect(await people(by())).toEqual([]);
  });

  it('still confirms a message that was stored before the block', async () => {
    const first = await connect(anna);
    send(first, `${chatId}-early`);
    await first.next('messageSent');
    await block();

    // The app lost the answer and sends the same message again.
    const second = await connect(anna);
    send(second, `${chatId}-early`);
    await second.next('messageSent');
    expect(second.received('messageFailed')).toEqual([]);
  });

  it('stops calls, and does not say why', async () => {
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    await block();

    annaSocket.socket.emit('requestCall', {
      targetUserId: badr.phoneNumber,
      isVideo: false,
    });
    await settle();
    expect(badrSocket.received('incomingCall')).toEqual([]);
    // For Anna it rings until nobody answers (calls.e2e-spec.ts).
    expect(annaSocket.received('callError')).toEqual([]);
  });

  it('stops adding the other person to a group', async () => {
    const other = await createUser(t.app, 'Other');
    await block();

    await http()
      .post('/chat/group/create')
      .set(anna.auth)
      .send({ name: 'Trip', participants: [badr.phoneNumber] })
      .expect(403);
    const { body } = await http()
      .post('/chat/group/create')
      .set(anna.auth)
      .send({ name: 'Trip', participants: [other.phoneNumber] })
      .expect(201);
    const groupId = (body as { data: { _id: string } }).data._id;
    await http()
      .post(`/chat/group/${groupId}/add`)
      .set(anna.auth)
      .send({ phoneNumbersToAdd: [badr.phoneNumber] })
      .expect(403);

    expect(
      await rooms.countDocuments({
        type: ChatRoomType.GROUP,
        participants: badr.id,
      }),
    ).toBe(0);
  });

  it('stops new chats, but an old chat can still be opened', async () => {
    await block();
    const open = () =>
      http()
        .post('/chat/private/resolve')
        .set(anna.auth)
        .send({ userId: badr.id });

    const { body } = await open().expect(200);
    expect(body).toMatchObject({ data: { roomId: chatId } });

    await rooms.deleteOne({ _id: chatId });
    await open().expect(403);
  });

  it('hides statuses, also private ones and those already posted', async () => {
    const post = (privacy: StatusPrivacy, clientStatusId: string) =>
      http()
        .post('/status/upload')
        .set(badr.auth)
        .send({
          clientStatusId,
          contentType: StatusContentType.TEXT,
          textContent: 'at the beach',
          privacy,
          ...(privacy === StatusPrivacy.PRIVATE && { audience: [anna.id] }),
        })
        .expect(201);
    const feedOfAnna = async () => {
      const { body } = await http()
        .get('/status/feed')
        .set(anna.auth)
        .expect(200);
      return (body as { data: { id: string }[] }).data.map((s) => s.id);
    };
    await post(StatusPrivacy.PUBLIC, `${chatId}-public`);
    await post(StatusPrivacy.PRIVATE, `${chatId}-private`);
    const seen = await feedOfAnna();
    expect(seen).toHaveLength(2);

    await block();
    const annaSocket = await connect(anna);
    await post(StatusPrivacy.PUBLIC, `${chatId}-later`);
    await settle();

    expect(await feedOfAnna()).toEqual([]);
    expect(annaSocket.received('statusReceived')).toEqual([]);
    for (const id of seen) {
      await http()
        .post(`/status/${id}/react`)
        .set(anna.auth)
        .send({ reaction: '❤️' })
        .expect(403);
      await http()
        .post(`/status/${id}/reply`)
        .set(anna.auth)
        .send({ message: 'where is that?' })
        .expect(403);
      annaSocket.socket.emit('statusViewed', { statusId: id });
    }
    await settle();
    expect(await statuses.countDocuments({ 'views.userId': anna.id })).toBe(0);
    expect(await messages.countDocuments({ chatRoomId: chatId })).toBe(0);
  });

  it('hides who is online, from the live event and the contact list', async () => {
    const other = await createUser(t.app, 'Other');
    await rooms.create({
      type: ChatRoomType.GROUP,
      name: 'Neighbours',
      participants: [anna, badr, other].map((u) => new Types.ObjectId(u.id)),
      admins: [other.phoneNumber],
    });
    await users.updateMany(
      {},
      { 'privacy.lastSeen': PrivacyAudience.EVERYONE },
    );
    await block();
    const annaSocket = await connect(anna);
    const otherSocket = await connect(other);
    await connect(badr);

    await otherSocket.next('userStatus');
    await settle();
    expect(annaSocket.received('userStatus')).not.toContainEqual(
      expect.objectContaining({ userId: badr.id }),
    );
    const { body } = await http()
      .post('/users/sync-contacts')
      .set(anna.auth)
      .send({ phoneNumbers: [badr.phoneNumber] })
      .expect(200);
    expect(body).toMatchObject({
      data: [{ _id: badr.id, isOnline: false }],
    });
  });
});
