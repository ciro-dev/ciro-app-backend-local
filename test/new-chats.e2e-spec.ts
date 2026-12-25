import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { ChatModule } from '../src/modules/chat/chat.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { StatusModule } from '../src/modules/status/status.module';
import {
  StatusContentType,
  StatusPrivacy,
} from '../src/modules/status/schemas/status.schema';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/**
 * An app ignores messages of a chat it does not know. So everyone who gets a
 * new chat must hear of it at once, with its members: the app takes the name
 * to show and the user id to block or report from them.
 */
describe('New chats (e2e)', () => {
  let t: TestApp;
  let anna: TestUser;
  let badr: TestUser;
  let cleo: TestUser;
  let sockets: TestSocket[];

  const post = (path: string, user: TestUser, body: object) =>
    request(t.app.getHttpServer()).post(path).set(user.auth).send(body);
  const connect = async (user: TestUser) => {
    const socket = await connectSocket(t.app, user.token);
    sockets.push(socket);
    return socket;
  };
  const member = ({ id, name, phoneNumber }: TestUser): unknown =>
    expect.objectContaining({ _id: id, name, phoneNumber });
  const chatWith = (...users: TestUser[]): unknown => ({
    room: expect.objectContaining({
      participants: users.map((user) => member(user)),
    }) as unknown,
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
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    sockets = [];
    anna = await createUser(t.app, 'Anna');
    badr = await createUser(t.app, 'Badr');
    cleo = await createUser(t.app, 'Cleo');
  });

  afterEach(() => {
    for (const s of sockets) s.close();
  });

  it('sends the members with a new private chat', async () => {
    const badrSocket = await connect(badr);

    await post('/chat/private/resolve', anna, { userId: badr.id }).expect(200);

    expect(await badrSocket.next('newChatRoom')).toEqual(chatWith(anna, badr));
  });

  it('sends the members with a new group, to its creator too', async () => {
    const badrSocket = await connect(badr);

    const { body } = await post('/chat/group/create', anna, {
      name: 'Trip',
      participants: [badr.phoneNumber],
    }).expect(201);

    expect(await badrSocket.next('newChatRoom')).toEqual(chatWith(anna, badr));
    expect((body as { data: unknown }).data).toEqual(
      expect.objectContaining({ participants: [member(anna), member(badr)] }),
    );
  });

  it('tells a person who is added to a group, and only that person', async () => {
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);
    const cleoSocket = await connect(cleo);
    const { body } = await post('/chat/group/create', anna, {
      name: 'Trip',
      participants: [badr.phoneNumber],
    }).expect(201);
    const groupId = (body as { data: { _id: string } }).data._id;
    await badrSocket.next('newChatRoom');

    await post(`/chat/group/${groupId}/add`, anna, {
      phoneNumbersToAdd: [badr.phoneNumber, cleo.phoneNumber],
    }).expect(200);

    expect(await cleoSocket.next('newChatRoom')).toEqual(
      chatWith(anna, badr, cleo),
    );
    // Her socket is in the room, so she gets the next message.
    annaSocket.socket.emit('sendMessage', {
      chatRoomId: groupId,
      content: 'welcome',
      clientMessageId: `${groupId}-1`,
    });
    await cleoSocket.next('newMessage');
    expect(badrSocket.received('newChatRoom')).toHaveLength(1);
  });

  it('tells both when a reply to a status opens a chat', async () => {
    for (const [user, contact] of [
      [anna, badr],
      [badr, anna],
    ]) {
      await post('/users/sync-contacts', user, {
        phoneNumbers: [contact.phoneNumber],
      }).expect(200);
    }
    const { body } = await post('/status/upload', badr, {
      clientStatusId: `status-of-${badr.id}`,
      contentType: StatusContentType.TEXT,
      textContent: 'at the beach',
      privacy: StatusPrivacy.PUBLIC,
    }).expect(201);
    const statusId = (body as { data: { id: string } }).data.id;
    const annaSocket = await connect(anna);
    const badrSocket = await connect(badr);

    await post(`/status/${statusId}/reply`, anna, {
      message: 'where is that?',
    }).expect(201);

    expect(await badrSocket.next('newChatRoom')).toEqual(chatWith(anna, badr));
    await badrSocket.next('newMessage');
    expect(badrSocket.received('newChatRoom')).toHaveLength(1);
    // Her reply came back over HTTP, without the name of the chat.
    expect(await annaSocket.next('newChatRoom')).toEqual(chatWith(anna, badr));
  });
});
