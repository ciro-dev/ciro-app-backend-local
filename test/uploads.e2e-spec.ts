import { readdirSync } from 'fs';
import request from 'supertest';
import { bootServer, productionEnv, TestServer } from './helpers/server';
import { connectSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/** A real 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const LOGIN_PAGE = Buffer.from(
  '<!doctype html><title>Ciro</title><form action="https://evil.example.test">',
);

/**
 * Release review item S9: nobody can put a web page on our address. The whole
 * server, because the headers of `/uploads` are a part of the fix.
 */
describe('Uploads (e2e)', () => {
  let server: TestServer;
  let user: TestUser;

  const http = () => request(server.app.getHttpServer());
  const upload = (
    path: string,
    content: Buffer,
    filename: string,
    contentType: string,
    fields: Record<string, string> = {},
  ) => {
    const req = http().post(path).set(user.auth);
    for (const [name, value] of Object.entries(fields)) req.field(name, value);
    return req.attach('file', content, { filename, contentType });
  };
  const STATUS = { contentType: 'image', privacy: 'public' };
  const files = (folder: string) => {
    try {
      return readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  };

  beforeAll(async () => {
    server = await bootServer(productionEnv());
    user = await createUser(server.app, 'Anna');
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  }, 60_000);

  it.each([
    ['page.html', 'text/html'],
    ['page.xhtml', 'application/xhtml+xml'],
    ['picture.svg', 'image/svg+xml'],
    ['data.xml', 'text/xml'],
  ])('refuses %s in chats and statuses', async (name, type) => {
    await upload('/chat/upload', LOGIN_PAGE, name, type).expect(400);
    await upload('/status/upload', LOGIN_PAGE, name, type, {
      ...STATUS,
      clientStatusId: name,
    }).expect(400);
    expect(files('uploads')).toEqual([]);
    expect(files('private-uploads/status')).toEqual([]);
  });

  it('refuses a web page that says it is a picture, and keeps no copy', async () => {
    const fake = ['me.jpg', 'image/jpeg'] as const;
    await upload('/chat/upload', LOGIN_PAGE, ...fake).expect(400);
    await upload('/users/me/avatar', LOGIN_PAGE, ...fake).expect(400);
    await upload('/status/upload', LOGIN_PAGE, ...fake, {
      ...STATUS,
      clientStatusId: 'fake',
    }).expect(400);
    for (const folder of [
      'uploads',
      'uploads/avatars',
      'private-uploads/status',
    ]) {
      expect(files(folder)).toEqual([]);
    }
  });

  it('gives an unknown file our own ending, and serves it as a download', async () => {
    const { body } = await upload(
      '/chat/upload',
      LOGIN_PAGE,
      'page.html',
      'application/octet-stream',
    ).expect(201);
    const { fileUrl, fileName } = (
      body as { data: { fileUrl: string; fileName: string } }
    ).data;
    expect(fileUrl).toMatch(/^\/uploads\/[0-9a-f-]{36}\.bin$/);
    expect(fileName).toBe('page.html');

    const { headers } = await http().get(fileUrl).expect(200);
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['content-disposition']).toBe('attachment');
    expect(headers['x-content-type-options']).toBe('nosniff');
  });

  // Release review item S10: that website would see who opens the picture.
  it('accepts no picture and no message file from another website', async () => {
    const friend = await createUser(server.app, 'Badr');
    const elsewhere = 'https://evil.example.test/spy.png';
    const createGroup = (avatarUrl: string) =>
      http()
        .post('/chat/group/create')
        .set(user.auth)
        .send({ name: 'Trip', participants: [friend.phoneNumber], avatarUrl });
    const updateGroup = (id: string, avatarUrl: unknown) =>
      http().patch(`/chat/group/${id}`).set(user.auth).send({ avatarUrl });

    await http()
      .put('/users/me')
      .set(user.auth)
      .send({ avatarUrl: elsewhere })
      .expect(400);
    await createGroup(elsewhere).expect(400);
    // Older apps send our own files with the server address.
    const { body } = await createGroup(
      'https://api.example.test/uploads/group.png',
    ).expect(201);
    const group = (body as { data: { _id: string; avatarUrl: string } }).data;
    expect(group.avatarUrl).toBe('/uploads/group.png');
    await updateGroup(group._id, elsewhere).expect(400);
    await updateGroup(group._id, { $gt: '' }).expect(400);
    await updateGroup(group._id, '/uploads/new.png').expect(200);

    const socket = await connectSocket(server.app, user.token);
    const send = (clientMessageId: string, file: Record<string, unknown>) =>
      socket.socket.emit('sendMessage', {
        chatRoomId: group._id,
        clientMessageId,
        content: '',
        type: 'video',
        ...file,
      });
    send('spy', { fileUrl: elsewhere });
    await socket.next('exception');
    send('own', {
      fileUrl: '/uploads/film.mp4',
      metadata: { thumbnailUrl: elsewhere, fileName: 'film.mp4' },
    });
    await socket.next('messageSent');
    socket.close();

    const messages = await http()
      .get(`/chat/rooms/${group._id}/messages`)
      .set(friend.auth)
      .expect(200);
    const files = (
      messages.body as { data: { fileUrl?: string; metadata?: object }[] }
    ).data.filter((message) => message.metadata || message.fileUrl);
    expect(files).toEqual([
      expect.objectContaining({
        fileUrl: '/uploads/film.mp4',
        metadata: { thumbnailUrl: '', fileName: 'film.mp4' },
      }),
    ]);
  });

  it('serves documents as downloads, and pictures to the dashboards too', async () => {
    const send = async (content: Buffer, name: string, type: string) => {
      const { body } = await upload('/chat/upload', content, name, type).expect(
        201,
      );
      const { fileUrl } = (body as { data: { fileUrl: string } }).data;
      return (await http().get(fileUrl).expect(200)).headers;
    };

    const pdf = await send(
      Buffer.from('%PDF-1.7'),
      'Bill.PDF',
      'application/pdf',
    );
    expect(pdf['content-type']).toBe('application/pdf');
    expect(pdf['content-disposition']).toBe('attachment');

    const picture = await send(PNG, 'me.png', 'image/png');
    expect(picture['content-type']).toBe('image/png');
    expect(picture['content-disposition']).toBeUndefined();
    expect(picture['x-content-type-options']).toBe('nosniff');
    expect(picture['cross-origin-resource-policy']).toBe('cross-origin');
  });
});
