import { getModelToken } from '@nestjs/mongoose';
import { existsSync, readdirSync } from 'fs';
import { Model, Types } from 'mongoose';
import { join } from 'path';
import request from 'supertest';
import {
  ChatRoom,
  ChatRoomDocument,
  ChatRoomType,
} from '../src/modules/chat/schemas/chat-room.schema';
import { bootServer, productionEnv, TestServer } from './helpers/server';
import { connectSocket, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/** A real 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Release review item S8: status files are not public, and "delete for
 * everyone" also deletes the files. The whole server, with its public folder.
 */
describe('Files of statuses and deleted messages (e2e)', () => {
  let server: TestServer;
  let anna: TestUser;
  let badr: TestUser;
  let rooms: Model<ChatRoomDocument>;
  let roomId: string;
  let annaSocket: TestSocket;
  let badrSocket: TestSocket;

  const http = () => request(server.app.getHttpServer());

  const upload = async (user: TestUser): Promise<string> => {
    const { body } = await http()
      .post('/chat/upload')
      .set(user.auth)
      .attach('file', PNG, { filename: 'me.png', contentType: 'image/png' })
      .expect(201);
    return (body as { data: { fileUrl: string } }).data.fileUrl;
  };
  const onDisk = (fileUrl: string) => existsSync(join('.', fileUrl));

  const send = async (
    from: TestSocket,
    fileUrl: string,
    metadata: Record<string, unknown> = {},
  ): Promise<string> => {
    const clientMessageId = new Types.ObjectId().toString();
    from.socket.emit('sendMessage', {
      chatRoomId: roomId,
      clientMessageId,
      type: 'video',
      content: 'look',
      fileUrl,
      metadata,
    });
    await waitFor(() =>
      from
        .received('messageSent')
        .some(
          (ack) =>
            (ack as { clientMessageId: string }).clientMessageId ===
            clientMessageId,
        ),
    );
    return clientMessageId;
  };
  const deleteForEveryone = async (from: TestSocket, id: string) => {
    from.socket.emit('deleteForEveryone', { clientMessageId: id });
    await waitFor(() =>
      from
        .received('messageDeleted')
        .some((m) => (m as { clientMessageId: string }).clientMessageId === id),
    );
  };

  beforeAll(async () => {
    server = await bootServer({
      ...productionEnv(),
      LIVEKIT_WS_URL: 'ws://127.0.0.1:1',
    });
    rooms = server.app.get(getModelToken(ChatRoom.name));
    anna = await createUser(server.app, 'Anna');
    badr = await createUser(server.app, 'Badr');
    const room = await rooms.create({
      type: ChatRoomType.PRIVATE,
      participants: [anna, badr].map((u) => new Types.ObjectId(u.id)),
    });
    roomId = room._id.toString();
    annaSocket = await connectSocket(server.app, anna.token);
    badrSocket = await connectSocket(server.app, badr.token);
  }, 120_000);

  afterAll(async () => {
    annaSocket?.close();
    badrSocket?.close();
    await server?.close();
  }, 60_000);

  it('keeps status files away from the public folder', async () => {
    const { body } = await http()
      .post('/status/upload')
      .set(anna.auth)
      .field('clientStatusId', 'status-1')
      .field('contentType', 'image')
      .field('privacy', 'public')
      .attach('file', PNG, { filename: 'me.png', contentType: 'image/png' })
      .expect(201);
    const { mediaUrl } = (body as { data: { mediaUrl: string } }).data;
    const [name] = readdirSync('private-uploads/status');

    expect(mediaUrl.endsWith(name)).toBe(true);
    await http().get(mediaUrl).set(anna.auth).expect(200);
    await http().get(mediaUrl).expect(401);
    await http().get(`/uploads/status/${name}`).expect(404);
    await http().get(`/private-uploads/status/${name}`).expect(404);
  });

  it('deletes the files with the message, and nothing of them is left', async () => {
    const [video, thumbnailUrl] = [await upload(anna), await upload(anna)];
    await http().get(video).expect(200);
    const id = await send(annaSocket, video, { thumbnailUrl });

    await deleteForEveryone(annaSocket, id);

    expect(onDisk(video)).toBe(false);
    expect(onDisk(thumbnailUrl)).toBe(false);
    await http().get(video).expect(404);
    const { body } = await http()
      .get(`/chat/rooms/${roomId}/messages`)
      .set(badr.auth)
      .expect(200);
    const message = (
      body as { data: { clientMessageId: string; isDeleted: boolean }[] }
    ).data.find((m) => m.clientMessageId === id);
    expect(message).toMatchObject({ isDeleted: true, content: '' });
    expect(message).not.toHaveProperty('fileUrl');
    expect(message).not.toHaveProperty('metadata');
  });

  it("does not delete a file that is also in someone else's message", async () => {
    const photo = await upload(badr);
    const original = await send(badrSocket, photo);

    // Anna names Badr's file in her own messages and deletes them.
    await deleteForEveryone(annaSocket, await send(annaSocket, photo));
    await deleteForEveryone(
      annaSocket,
      await send(annaSocket, '', { thumbnailUrl: photo }),
    );
    expect(onDisk(photo)).toBe(true);

    await deleteForEveryone(badrSocket, original);
    expect(onDisk(photo)).toBe(false);
  });

  it('does not delete the picture of a group', async () => {
    const picture = await upload(badr);
    await rooms.create({
      type: ChatRoomType.GROUP,
      name: 'Family',
      avatarUrl: picture,
      participants: [new Types.ObjectId(badr.id)],
      admins: [badr.phoneNumber],
    });

    await deleteForEveryone(annaSocket, await send(annaSocket, picture));
    expect(onDisk(picture)).toBe(true);
  });
});

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('It did not happen within 5 s');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
