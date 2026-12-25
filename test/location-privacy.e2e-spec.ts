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
import { LocationBatchService } from '../src/modules/map/location-batch.service';
import { MapModule } from '../src/modules/map/map.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { StatusModule } from '../src/modules/status/status.module';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, settle, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

const HOME = { longitude: 46.675296, latitude: 24.713552 };
const EXACT = [HOME.longitude, HOME.latitude];
const COARSE = [46.67, 24.71];

interface Pin {
  _id: string;
  name: string;
  phoneNumber?: string;
  isCoarse?: boolean;
  location: { coordinates: number[] };
}

/**
 * Release review item S11: only mutual contacts see where a person is, and a
 * stranger never gets a phone number from the map. Real sockets and database.
 *
 * Salma shares her location. Friend and she have each other's numbers.
 * Stranger only has a chat with her. Blocked is a mutual contact who blocked
 * her.
 */
describe('Location privacy (e2e)', () => {
  let t: TestApp;
  let users: Model<UserDocument>;
  let rooms: Model<ChatRoomDocument>;
  let salma: TestUser;
  let friend: TestUser;
  let stranger: TestUser;
  let blocked: TestUser;
  let sockets: TestSocket[];

  const http = () => request(t.app.getHttpServer());
  const connect = async (user: TestUser) => {
    const socket = await connectSocket(t.app, user.token);
    sockets.push(socket);
    return socket;
  };
  /** Salma's pin on [viewer]'s map, or undefined. */
  const pinOn = async (viewer: TestUser, path: string) => {
    const res = await http()
      .get(`/map/${path}`)
      .query(path === 'nearby' ? HOME : {})
      .set(viewer.auth)
      .expect(200);
    const { users: pins } = (res.body as { data: { users: Pin[] } }).data;
    return pins.find((pin) => pin._id === salma.id);
  };
  const share = async (from: TestSocket) => {
    from.socket.emit('shareLocation', HOME);
    await settle();
    // Sent every 5 s; the test does not wait for the timer.
    t.app.get(LocationBatchService)['flush']();
    await settle();
  };
  const postOnMap = (clientStatusId: string, author = salma) =>
    http()
      .post('/status/upload')
      .set(author.auth)
      .send({
        clientStatusId,
        contentType: 'text',
        textContent: 'I am here',
        privacy: 'showOnMap',
        ...HOME,
      });

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        ChatModule,
        StatusModule,
        MapModule,
      ],
    });
    users = t.app.get(getModelToken(User.name));
    rooms = t.app.get(getModelToken(ChatRoom.name));
    await users.syncIndexes();
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    sockets = [];
    [salma, friend, stranger, blocked] = await Promise.all(
      ['Salma', 'Friend', 'Stranger', 'Blocked'].map((n) =>
        createUser(t.app, n),
      ),
    );
    await users.updateOne(
      { _id: salma.id },
      { syncedContacts: [friend.phoneNumber, blocked.phoneNumber] },
    );
    await users.updateMany(
      { _id: { $in: [friend.id, blocked.id] } },
      { syncedContacts: [salma.phoneNumber] },
    );
    await users.updateOne({ _id: blocked.id }, { blockedUsers: [salma.id] });
    // Everybody has a chat with Salma, so a chat alone must not be enough.
    await rooms.create(
      [friend, stranger, blocked].map((other) => ({
        type: ChatRoomType.PRIVATE,
        participants: [salma, other].map((u) => new Types.ObjectId(u.id)),
      })),
    );
  });

  afterEach(() => {
    for (const s of sockets) s.close();
  });

  it('sends the live location only to mutual contacts', async () => {
    const [salmaSocket, friendSocket, strangerSocket, blockedSocket] =
      await Promise.all([salma, friend, stranger, blocked].map(connect));

    await share(salmaSocket);

    expect(friendSocket.received('locationUpdate')).toEqual([
      {
        updates: [
          expect.objectContaining({
            userId: salma.id,
            ...HOME,
            isOnline: true,
          }),
        ],
      },
    ]);
    expect(strangerSocket.received('locationUpdate')).toEqual([]);
    expect(blockedSocket.received('locationUpdate')).toEqual([]);

    salmaSocket.socket.emit('stopSharingLocation');
    await expect(friendSocket.next('locationHidden')).resolves.toEqual({
      userId: salma.id,
    });
    await settle();
    expect(strangerSocket.received('locationHidden')).toEqual([]);
    expect(blockedSocket.received('locationHidden')).toEqual([]);
  });

  it.each(['visible', 'nearby'])(
    'shows the exact position on GET /map/%s only to mutual contacts',
    async (path) => {
      await share(await connect(salma));

      expect((await pinOn(friend, path))?.location.coordinates).toEqual(EXACT);
      expect(await pinOn(stranger, path)).toBeUndefined();
      expect(await pinOn(blocked, path)).toBeUndefined();
    },
  );

  it('hides the position from everybody after the contacts are deleted', async () => {
    await http().delete('/users/me/contacts').set(salma.auth).expect(200);
    expect(
      (await users.findById(salma.id).select('+syncedContacts').lean())
        ?.syncedContacts,
    ).toEqual([]);

    const friendSocket = await connect(friend);
    await share(await connect(salma));

    expect(friendSocket.received('locationUpdate')).toEqual([]);
    expect(await pinOn(friend, 'visible')).toBeUndefined();
    await http().delete('/users/me/contacts').expect(401);
  });

  it('gives strangers a rough position and no phone number on Explore', async () => {
    const [strangerSocket, blockedSocket] = await Promise.all(
      [stranger, blocked].map(connect),
    );

    await postOnMap(`${salma.id}-1`).expect(201);

    const live = await strangerSocket.next<Pin>('exploreStatusAdded');
    expect(live).toMatchObject({ _id: salma.id, name: 'Salma' });
    expect(live.location.coordinates).toEqual(COARSE);
    expect(live).not.toHaveProperty('phoneNumber');
    await settle();
    expect(blockedSocket.received('exploreStatusAdded')).toEqual([]);

    const seenByStranger = await pinOn(stranger, 'explore');
    expect(seenByStranger?.location.coordinates).toEqual(COARSE);
    expect(seenByStranger).not.toHaveProperty('phoneNumber');
    expect(await pinOn(friend, 'explore')).toMatchObject({
      phoneNumber: salma.phoneNumber,
      location: { coordinates: EXACT },
    });
    expect(await pinOn(blocked, 'explore')).toBeUndefined();
  });

  it('shows nobody a person in Ghost Mode', async () => {
    await postOnMap(`${salma.id}-1`).expect(201);
    const [friendSocket, strangerSocket] = await Promise.all(
      [friend, stranger].map(connect),
    );

    await http()
      .patch('/map/ghost-mode')
      .set(salma.auth)
      .send({ enabled: true })
      .expect(200);

    await expect(friendSocket.next('locationHidden')).resolves.toEqual({
      userId: salma.id,
    });
    for (const viewer of [friend, stranger]) {
      expect(await pinOn(viewer, 'explore')).toBeUndefined();
      expect(await pinOn(viewer, 'visible')).toBeUndefined();
    }
    await postOnMap(`${salma.id}-2`).expect(201);
    await settle();
    expect(strangerSocket.received('locationHidden')).toEqual([]);
    expect(strangerSocket.received('exploreStatusAdded')).toEqual([]);
  });

  it('does not answer with the status of another person', async () => {
    await postOnMap(`${salma.id}-1`).expect(201);

    const res = await postOnMap(`${salma.id}-1`, stranger).expect(409);
    expect(JSON.stringify(res.body)).not.toContain('I am here');
    // A repeated request of the author still gets the first answer.
    await postOnMap(`${salma.id}-1`).expect(200);
  });
});
