import { getQueueToken } from '@nestjs/bullmq';
import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { Model, Types } from 'mongoose';
import { join } from 'path';
import request from 'supertest';
import { setTimeout as wait } from 'timers/promises';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { OpsAlertService } from '../src/common/ops-alert/ops-alert.service';
import { chatFilePath } from '../src/modules/chat/chat-media';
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
import { ModerationModule } from '../src/modules/moderation/moderation.module';
import { REPORT_FILES_DIR } from '../src/modules/moderation/report-files';
import { REPORTS_PER_DAY } from '../src/modules/moderation/reports.service';
import {
  Report,
  ReportDocument,
  ReportTarget,
} from '../src/modules/moderation/schemas/report.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import {
  MODERATION_PROVIDER,
  type ModerationProvider,
} from '../src/modules/reels/moderation/moderation-provider';
import {
  REELS_MODERATION_QUEUE,
  ReelsModerationProcessor,
} from '../src/modules/reels/reels-moderation.processor';
import {
  ReelComment,
  ReelCommentDocument,
} from '../src/modules/reels/schemas/reel-comment.schema';
import {
  Reel,
  ReelDocument,
  ReelStatus,
} from '../src/modules/reels/schemas/reel.schema';
import {
  Status,
  StatusContentType,
  StatusDocument,
  StatusPrivacy,
} from '../src/modules/status/schemas/status.schema';
import { statusFilePath } from '../src/modules/status/status-media';
import { avatarFilePath } from '../src/modules/users/avatar-storage';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { bootTestApp, TEST_ADMIN_KEY, TestApp } from './helpers/replset';
import { connectSocket, TestSocket } from './helpers/sockets';
import { createUser, TestUser } from './helpers/users';

const ADMIN = { 'x-admin-key': TEST_ADMIN_KEY };
/** Without an SMS provider every login code is this one. */
const TEST_CODE = '123456';

interface ListedReport {
  id: string;
  targetType: string;
  author: { id: string; name: string; banned: boolean } | null;
  text: string | null;
  link: string | null;
  file: string | null;
  reportsCount: number;
  reports: { reporterId: string; reason: string; customReason: string }[];
  decision: string | null;
}

/** A small valid file at [path], as an upload left it. */
async function putFile(path: string, text = 'picture'): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
}

/**
 * Release review item P2: people report users and content, staff decide, and
 * a ban keeps a person out. Real sockets, database, Redis and files.
 */
describe('Moderation (e2e)', () => {
  let t: TestApp;
  let users: Model<UserDocument>;
  let rooms: Model<ChatRoomDocument>;
  let messages: Model<MessageDocument>;
  let statuses: Model<StatusDocument>;
  let reels: Model<ReelDocument>;
  let comments: Model<ReelCommentDocument>;
  let reports: Model<ReportDocument>;
  let alerts: jest.SpyInstance;
  let anna: TestUser;
  let badr: TestUser;
  let stranger: TestUser;
  let sockets: TestSocket[];

  const http = () => request(t.app.getHttpServer());
  const connect = async (user: TestUser) => {
    const socket = await connectSocket(t.app, user.token);
    sockets.push(socket);
    return socket;
  };
  const report = (
    by: TestUser,
    targetType: string,
    targetId: string,
    reason: Record<string, unknown> = { reason: 'harassment' },
  ) =>
    http()
      .post('/reports')
      .set(by.auth)
      .send({ targetType, targetId, ...reason });
  const openReports = async (): Promise<ListedReport[]> => {
    const res = await http().get('/admin/reports').set(ADMIN).expect(200);
    return (res.body as { data: { items: ListedReport[] } }).data.items;
  };
  const decide = (id: string, decision: string, note?: string) =>
    http()
      .post(`/admin/reports/${id}/decision`)
      .set(ADMIN)
      .send({ decision, note });
  const makeRoom = (type: ChatRoomType, members: TestUser[], more = {}) =>
    rooms.create({
      type,
      participants: members.map((u) => new Types.ObjectId(u.id)),
      ...more,
    });
  const makeMessage = async (room: ChatRoomDocument, more = {}) => {
    const clientMessageId = randomUUID();
    await messages.create({
      chatRoomId: room._id,
      senderId: new Types.ObjectId(badr.id),
      content: 'a bad thing',
      clientMessageId,
      ...more,
    });
    return clientMessageId;
  };

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        ChatModule,
        ModerationModule,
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
    reels = t.app.get(getModelToken(Reel.name));
    comments = t.app.get(getModelToken(ReelComment.name));
    reports = t.app.get(getModelToken(Report.name));
    await reports.init();
    alerts = jest
      .spyOn(t.app.get(OpsAlertService), 'alert')
      .mockResolvedValue(undefined);
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  beforeEach(async () => {
    sockets = [];
    alerts.mockClear();
    await reports.deleteMany({});
    anna = await createUser(t.app, 'Anna');
    badr = await createUser(t.app, 'Badr');
    stranger = await createUser(t.app, 'Stranger');
  });

  afterEach(() => {
    for (const s of sockets) s.close();
  });

  describe('reporting', () => {
    it('takes a message only from somebody in the chat, and tells staff', async () => {
      const room = await makeRoom(ChatRoomType.PRIVATE, [anna, badr]);
      const messageId = await makeMessage(room);

      await report(stranger, 'message', messageId).expect(404);
      expect(await reports.countDocuments()).toBe(0);

      const res = await report(anna, 'message', messageId, {
        reason: 'other',
        customReason: 'He asks for money',
      }).expect(200);
      expect(res.body).toMatchObject({
        data: { reported: true, alreadyReported: false },
      });
      const [open] = await openReports();
      expect(open).toMatchObject({
        targetType: 'message',
        author: { id: badr.id, name: 'Badr', banned: false },
        text: 'a bad thing',
        reportsCount: 1,
        reports: [
          {
            reporterId: anna.id,
            reason: 'other',
            customReason: 'He asks for money',
          },
        ],
      });
      expect(alerts).toHaveBeenCalledWith(
        'CONTENT_REPORTED',
        expect.any(String),
        { reportId: open.id, reason: 'other' },
      );
    });

    it('opens one report per thing, with everybody who reported it', async () => {
      const others = await Promise.all(
        Array.from({ length: 8 }, (_, i) => createUser(t.app, `Reporter ${i}`)),
      );

      const answers = await Promise.all(
        others.map((user) => report(user, 'user', badr.id)),
      );

      expect(answers.map((a) => a.status)).toEqual(others.map(() => 200));
      const again = await report(others[0], 'user', badr.id).expect(200);
      expect(again.body).toMatchObject({ data: { alreadyReported: true } });
      const open = await openReports();
      expect(open).toHaveLength(1);
      expect(open[0].reportsCount).toBe(others.length);
      expect(alerts).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no reason', { reason: undefined }],
      ['an unknown reason', { reason: 'boring' }],
      ['"other" without words', { reason: 'other', customReason: '  ' }],
    ])('refuses a report with %s', async (_, reason) => {
      await report(anna, 'user', badr.id, reason).expect(400);
    });

    it('refuses a report about oneself, about nothing, and without a login', async () => {
      await report(anna, 'user', anna.id).expect(400);
      await report(anna, 'user', new Types.ObjectId().toString()).expect(404);
      await report(anna, 'user', 'x').expect(404);
      await report(anna, 'reel', badr.id).expect(400);
      await http().post('/reports').send({}).expect(401);
    });

    it('takes a group only from a member', async () => {
      const group = await makeRoom(ChatRoomType.GROUP, [anna, badr], {
        name: 'Bad group',
      });
      const id = group._id.toString();

      await report(stranger, 'group', id).expect(404);
      await report(anna, 'group', id).expect(200);

      expect((await openReports())[0]).toMatchObject({
        targetType: 'group',
        author: null,
        text: 'Bad group',
      });
    });

    it('stops one person after the daily limit', async () => {
      const redis = t.app.get<{ set: (...a: unknown[]) => Promise<unknown> }>(
        'REDIS_CLIENT',
      );
      await redis.set(`reports:${anna.id}`, REPORTS_PER_DAY, 'EX', 60);

      await report(anna, 'user', badr.id).expect(429);
      await report(stranger, 'user', badr.id).expect(200);
    });
  });

  describe('staff', () => {
    it('need the admin key', async () => {
      const id = new Types.ObjectId().toString();
      for (const call of [
        http().get('/admin/reports'),
        http().get(`/admin/reports/${id}/file`),
        http().post(`/admin/reports/${id}/decision`),
        http().put(`/admin/users/${badr.id}/ban`),
        http().delete(`/admin/users/${badr.id}/ban`),
      ]) {
        await call.set(anna.auth).expect(401);
      }
    });

    const makeStatus = async () => {
      await users.updateOne(
        { _id: anna.id },
        { syncedContacts: [badr.phoneNumber] },
      );
      await users.updateOne(
        { _id: badr.id },
        { syncedContacts: [anna.phoneNumber] },
      );
      const name = `${randomUUID()}.jpg`;
      const status = await statuses.create({
        clientStatusId: randomUUID(),
        authorId: new Types.ObjectId(badr.id),
        contentType: StatusContentType.IMAGE,
        mediaUrl: `/status/media/x/${name}`,
        privacy: StatusPrivacy.PUBLIC,
        expiresAt: new Date(Date.now() + 60_000),
      });
      const path = statusFilePath(status.mediaUrl)!;
      await putFile(path, 'the picture');
      return { id: status._id.toString(), path };
    };

    it('get a copy of a status picture that stays after the status is gone', async () => {
      const { id } = await makeStatus();
      await report(stranger, 'status', id).expect(404);
      await report(anna, 'status', id).expect(200);
      await statuses.deleteOne({ _id: id });
      const [open] = await openReports();

      const file = await http().get(open.file!).set(ADMIN).expect(200);
      expect(file.headers['content-disposition']).toMatch(/^attachment/);
      expect((file.body as Buffer).toString()).toBe('the picture');

      await decide(open.id, 'remove').expect(200);
      expect(existsSync(join(REPORT_FILES_DIR, `${open.id}.jpg`))).toBe(false);
      await http().get(open.file!).set(ADMIN).expect(404);
    });

    it('delete a status with its picture', async () => {
      const { id, path } = await makeStatus();
      await report(anna, 'status', id).expect(200);

      await decide((await openReports())[0].id, 'remove').expect(200);

      expect(await statuses.countDocuments({ _id: id })).toBe(0);
      expect(existsSync(path)).toBe(false);
    });

    it('delete a message with its file for everybody in the chat', async () => {
      const room = await makeRoom(ChatRoomType.PRIVATE, [anna, badr]);
      const fileUrl = `/uploads/${randomUUID()}.pdf`;
      await putFile(chatFilePath(fileUrl)!);
      const messageId = await makeMessage(room, { fileUrl });
      const annaSocket = await connect(anna);
      const badrSocket = await connect(badr);
      await report(anna, 'message', messageId).expect(200);

      await decide((await openReports())[0].id, 'remove').expect(200);

      const event = {
        clientMessageId: messageId,
        chatRoomId: room._id.toString(),
      };
      await expect(annaSocket.next('messageDeleted')).resolves.toEqual(event);
      await expect(badrSocket.next('messageDeleted')).resolves.toEqual(event);
      expect(existsSync(chatFilePath(fileUrl)!)).toBe(false);
      expect(
        await messages.findOne({ clientMessageId: messageId }).lean(),
      ).toMatchObject({ isDeleted: true, content: '' });
      expect(await openReports()).toEqual([]);
    });

    it('delete a comment and a reel, and show a hidden reel again', async () => {
      const [bad, fine] = await reels.create(
        [ReelStatus.PUBLISHED, ReelStatus.HIDDEN].map((status) => ({
          creatorId: new Types.ObjectId(badr.id),
          videoUrl: `/uploads/reels/${randomUUID()}.mp4`,
          thumbnailUrl: '',
          description: 'a reel',
          status,
          commentsCount: 1,
        })),
      );
      const video = join('.', bad.videoUrl);
      await putFile(video);
      const comment = await comments.create({
        videoId: fine._id,
        authorId: new Types.ObjectId(badr.id),
        text: 'a bad comment',
      });

      await report(anna, 'comment', comment._id.toString()).expect(200);
      expect((await openReports())[0].text).toBe('a bad comment');
      await decide((await openReports())[0].id, 'remove').expect(200);
      expect(await comments.countDocuments({ _id: comment._id })).toBe(0);
      expect((await reels.findById(fine._id))!.commentsCount).toBe(0);

      await http()
        .post(`/api/reels/${bad._id.toString()}/report`)
        .set(anna.auth)
        .send({ reason: 'child_safety' })
        .expect((res) => expect(res.status).toBeLessThan(300));
      const [reel] = await openReports();
      expect(reel).toMatchObject({
        targetType: 'reel',
        author: { id: badr.id },
        link: bad.videoUrl,
      });
      await decide(reel.id, 'remove').expect(200);
      expect(await reels.countDocuments({ _id: bad._id })).toBe(0);
      expect(existsSync(video)).toBe(false);

      const hidden = await reports.create({
        targetType: ReportTarget.REEL,
        targetId: fine._id,
        authorId: new Types.ObjectId(badr.id),
      });
      await decide(hidden._id.toString(), 'dismiss').expect(200);
      expect((await reels.findById(fine._id))!.status).toBe(
        ReelStatus.PUBLISHED,
      );
    });

    it('delete a group with its messages and files', async () => {
      const avatarUrl = `/uploads/${randomUUID()}.jpg`;
      const fileUrl = `/uploads/${randomUUID()}.jpg`;
      await putFile(chatFilePath(avatarUrl)!);
      await putFile(chatFilePath(fileUrl)!);
      const group = await makeRoom(ChatRoomType.GROUP, [anna, badr], {
        name: 'Bad group',
        avatarUrl,
      });
      await makeMessage(group, { fileUrl });
      await makeMessage(group);
      await report(anna, 'group', group._id.toString()).expect(200);
      const [open] = await openReports();

      // A group has no single author.
      await decide(open.id, 'ban').expect(400);
      expect(await rooms.countDocuments({ _id: group._id })).toBe(1);
      await decide(open.id, 'remove').expect(200);

      expect(await rooms.countDocuments({ _id: group._id })).toBe(0);
      expect(await messages.countDocuments({ chatRoomId: group._id })).toBe(0);
      expect(existsSync(chatFilePath(fileUrl)!)).toBe(false);
      expect(existsSync(chatFilePath(avatarUrl)!)).toBe(false);
    });

    it('clear the name, picture and text of a user', async () => {
      const avatarUrl = `/uploads/avatars/${randomUUID()}.jpg`;
      await putFile(avatarFilePath(avatarUrl)!);
      await users.updateOne(
        { _id: badr.id },
        { name: 'Bad name', bio: 'Bad text', avatarUrl },
      );
      await report(anna, 'user', badr.id).expect(200);
      const [open] = await openReports();
      expect(open.text).toBe('Bad name\nBad text');

      await decide(open.id, 'remove').expect(200);

      expect(await users.findById(badr.id).lean()).toMatchObject({
        name: 'Ciro User',
        bio: '',
        avatarUrl: '',
      });
      expect(existsSync(avatarFilePath(avatarUrl)!)).toBe(false);
    });

    it('decide once', async () => {
      await report(anna, 'user', badr.id).expect(200);
      const [{ id }] = await openReports();

      await decide(id, 'delete-everything').expect(400);
      await decide(id, 'dismiss', 'Looks fine').expect(200);
      await decide(id, 'ban').expect(409);

      const closed = await http()
        .get('/admin/reports?status=closed')
        .set(ADMIN)
        .expect(200);
      expect(closed.body).toMatchObject({
        data: {
          items: [{ id, decision: 'dismiss', note: 'Looks fine' }],
          nextCursor: null,
        },
      });
      expect((await users.findById(badr.id))!.bannedAt).toBeUndefined();
    });

    it('read the list in pages, the oldest first', async () => {
      const targets = [badr, stranger, await createUser(t.app, 'Third')];
      for (const { id } of targets) await report(anna, 'user', id).expect(200);

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res = await http()
          .get(`/admin/reports?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
          .set(ADMIN)
          .expect(200);
        const { data } = res.body as {
          data: { items: ListedReport[]; nextCursor: string | null };
        };
        seen.push(...data.items.map((item) => item.author!.id));
        cursor = data.nextCursor;
      } while (cursor);
      expect(seen).toEqual(targets.map((target) => target.id));
    });
  });

  describe('the content check of a new reel', () => {
    it('runs again after the checking service was down, and staff hear about it', async () => {
      const reel = await reels.create({
        creatorId: new Types.ObjectId(badr.id),
        videoUrl: '/uploads/reels/x.mp4',
        thumbnailUrl: '',
        description: 'a reel',
      });
      const id = reel._id.toString();
      const hourAgo = new Date(Date.now() - 3_600_000);
      await reels.collection.updateOne(
        { _id: reel._id },
        { $set: { updatedAt: hourAgo } },
      );
      const analyze = jest
        .spyOn(t.app.get<ModerationProvider>(MODERATION_PROVIDER), 'analyze')
        .mockRejectedValue(new Error('down'));
      const queue = t.app.get<Queue>(getQueueToken(REELS_MODERATION_QUEUE));
      const sweep = () => t.app.get(ReelsModerationProcessor)['sweep']();
      const until = async (done: () => Promise<boolean>) => {
        for (let i = 0; i < 100 && !(await done()); i++) await wait(50);
      };

      await queue.add('moderate', { reelId: id }, { jobId: id, attempts: 1 });
      await until(async () => !(await queue.getJob(id)));
      expect(analyze).toHaveBeenCalled();
      expect((await reels.findById(id))!.status).toBe(
        ReelStatus.PENDING_MODERATION,
      );

      analyze.mockResolvedValue({ verdict: 'clean' });
      await sweep();
      await until(
        async () => (await reels.findById(id))!.status === ReelStatus.PUBLISHED,
      );

      expect((await reels.findById(id))!.status).toBe(ReelStatus.PUBLISHED);
      expect(alerts).toHaveBeenCalledWith(
        'REELS_NOT_CHECKED',
        expect.stringContaining('1 new reel(s)'),
      );
    });
  });

  describe('a ban', () => {
    it('ends every login, hides the person, and can be taken back', async () => {
      await users.updateOne({ _id: badr.id }, { ciroId: `b${badr.id}` });
      await reels.create({
        creatorId: new Types.ObjectId(badr.id),
        videoUrl: '/uploads/reels/x.mp4',
        thumbnailUrl: '',
        description: 'a reel',
        status: ReelStatus.PUBLISHED,
      });
      const room = await makeRoom(ChatRoomType.PRIVATE, [anna, badr]);
      const badrSocket = await connect(badr);
      const annaSocket = await connect(anna);
      const reelsOfBadr = async () => {
        const res = await http()
          .get(`/api/reels?creatorId=${badr.id}`)
          .set(anna.auth)
          .expect(200);
        return (res.body as { data: { items: unknown[] } }).data.items.length;
      };
      const profile = () =>
        http().get(`/users/ciro-id/b${badr.id}`).set(anna.auth);
      expect(await reelsOfBadr()).toBe(1);
      await profile().expect(200);
      await report(anna, 'user', badr.id).expect(200);

      await decide((await openReports())[0].id, 'ban').expect(200);

      await expect(badrSocket.next('sessionRevoked')).resolves.toMatchObject({
        reason: 'banned',
      });
      expect(badrSocket.socket.connected).toBe(false);
      await expect(connectSocket(t.app, badr.token)).rejects.toThrow();
      await http().get('/users/me').set(badr.auth).expect(401);
      expect(await reelsOfBadr()).toBe(0);
      await profile().expect(404);
      annaSocket.socket.emit('sendMessage', {
        chatRoomId: room._id.toString(),
        content: 'hello?',
        clientMessageId: randomUUID(),
      });
      await expect(annaSocket.next('messageFailed')).resolves.toMatchObject({
        reason: 'not_allowed',
      });

      await http().delete(`/admin/users/${badr.id}/ban`).set(ADMIN).expect(200);
      expect(await reelsOfBadr()).toBe(1);
      await http().get('/users/me').set(badr.auth).expect(200);
    });

    it('refuses a new login after the right code, and an old refresh token', async () => {
      const login = async (code: string) => {
        await http()
          .post('/auth/send-otp')
          .send({ phoneNumber: badr.phoneNumber });
        return http()
          .post('/auth/verify-otp')
          .send({ phoneNumber: badr.phoneNumber, code });
      };
      const before = await login(TEST_CODE);
      const { refreshToken } = (
        before.body as { data: { refreshToken: string } }
      ).data;
      expect(refreshToken).toEqual(expect.any(String));
      await http()
        .put(`/admin/users/${badr.id}/ban`)
        .set(ADMIN)
        .send({ reason: 'Sells drugs' })
        .expect(200);

      const wrong = await login('000000');
      expect(wrong.status).toBe(401);
      expect(JSON.stringify(wrong.body)).not.toContain('BANNED');
      const right = await login(TEST_CODE);
      expect(right.status).toBe(403);
      expect(right.body).toMatchObject({ error: 'ACCOUNT_BANNED' });
      expect(JSON.stringify(right.body)).not.toContain('drugs');
      await http()
        .post('/auth/refresh')
        .send({ refreshToken })
        .expect((res) => expect(res.status).toBe(401));
    });

    it('works without a report, and needs a reason', async () => {
      const ban = (id: string, body: object) =>
        http().put(`/admin/users/${id}/ban`).set(ADMIN).send(body);
      await ban(badr.id, {}).expect(400);
      await ban(new Types.ObjectId().toString(), { reason: 'x' }).expect(404);
      await ban(badr.id, { reason: 'Police request' }).expect(200);

      expect(await users.findById(badr.id).lean()).toMatchObject({
        banReason: 'Police request',
        bannedAt: expect.any(Date) as Date,
      });
    });
  });
});
