import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Model } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { ChatModule } from '../src/modules/chat/chat.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { PHONE_LOOKUPS_PER_DAY } from '../src/modules/users/phone-lookup-limit.service';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { bootTestApp, TestApp } from './helpers/replset';
import { connectSocket, settle } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

/**
 * Release review item S17: nobody can test all numbers of a country to learn
 * who uses the app.
 */
describe('Phone number lookups (e2e)', () => {
  let t: TestApp;
  let tester: TestUser;
  let friend: TestUser;

  const post = (path: string, body: object) =>
    request(t.app.getHttpServer()).post(path).set(tester.auth).send(body);
  const sync = (phoneNumbers: string[]) =>
    post('/users/sync-contacts', { phoneNumbers });
  const numbers = (count: number) =>
    Array.from({ length: count }, (_, i) => `+9665${10_000_000 + i}`);
  /** As if [tester] had asked about that many numbers today. */
  const asked = (count: number) =>
    t.redis.set(`phone-lookups:${tester.id}`, count, 'EX', 60);

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        ChatModule,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    tester = await createUser(t.app, 'Tester');
    friend = await createUser(t.app, 'Friend');
  });

  it('takes an address book of 5000 numbers, and not more', async () => {
    await sync(numbers(5001)).expect(400);

    const res = await sync([friend.phoneNumber, ...numbers(4999)]).expect(200);
    const found = (res.body as { data: { phoneNumber: string }[] }).data;
    expect(found.map((user) => user.phoneNumber)).toEqual([friend.phoneNumber]);
  });

  it('refuses new numbers after the daily limit, but not the same address book', async () => {
    const book = [friend.phoneNumber, ...numbers(20)];
    await sync(book).expect(200);
    await asked(PHONE_LOOKUPS_PER_DAY);

    await sync([...book, '+966500000001']).expect(429);
    await sync(book).expect(200);

    const users = t.app.get<Model<UserDocument>>(getModelToken(User.name));
    const saved = await users.findById(tester.id);
    expect(saved?.syncedContacts).toEqual(book);
  });

  it('counts numbers that are added to a group or called', async () => {
    const socket = await connectSocket(t.app, tester.token);
    const call = () =>
      socket.socket.emit('requestCall', {
        targetUserId: '+966500000002',
        isVideo: false,
      });

    call();
    await expect(socket.next('callError')).resolves.toEqual({
      reason: 'user_not_found',
    });
    expect(await t.redis.get(`phone-lookups:${tester.id}`)).toBe('1');

    await asked(PHONE_LOOKUPS_PER_DAY);
    call();
    await settle();
    expect(socket.received('callError').slice(1)).toEqual([
      { reason: 'call_failed' },
    ]);
    await post('/chat/group/create', {
      name: 'Group',
      participants: [friend.phoneNumber],
    }).expect(429);
    socket.close();
  });
});
