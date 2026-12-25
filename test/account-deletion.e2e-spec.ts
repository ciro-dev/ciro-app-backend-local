import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import request, { type Response } from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AccountCleanupService } from '../src/modules/account-deletion/account-cleanup.service';
import { AccountDeletionModule } from '../src/modules/account-deletion/account-deletion.module';
import {
  AccountDeletion,
  AccountDeletionDocument,
} from '../src/modules/account-deletion/schemas/account-deletion.schema';
import { AuthModule } from '../src/modules/auth/auth.module';
import { AuthService } from '../src/modules/auth/auth.service';
import {
  AuthSession,
  AuthSessionDocument,
} from '../src/modules/auth/schemas/auth-session.schema';
import {
  ChatRoom,
  ChatRoomDocument,
  ChatRoomType,
} from '../src/modules/chat/schemas/chat-room.schema';
import {
  Message,
  MessageDocument,
  MessageType,
} from '../src/modules/chat/schemas/message.schema';
import {
  Car,
  CarDocument,
} from '../src/modules/ciro-fuel/cars/schemas/car.schema';
import { PUSH_WALLET_REFUND_COMPLETED } from '../src/modules/ciro-fuel/ciro-fuel-payment/wallet-refund.templates';
import {
  OwnerDrivers,
  OwnerDriversDocument,
} from '../src/modules/ciro-fuel/owner-drivers/schemas/owner-drivers.schema';
import { PushService } from '../src/modules/notifications/push.service';
import {
  APPLE_CONFIG,
  type AppleConfig,
} from '../src/modules/payments/apple/apple.config';
import {
  APPLE_VERIFIER,
  type AppleNotification,
  type AppleTransaction,
  type AppleVerifier,
} from '../src/modules/payments/apple/apple-verifier';
import { PaymentStatus } from '../src/modules/payments/enums/payment-status.enum';
import { PaymentsService } from '../src/modules/payments/payments.service';
import {
  Payment,
  PaymentDocument,
} from '../src/modules/payments/schemas/payment.schema';
import { RedisModule } from '../src/modules/redis/redis.module';
import {
  Follow,
  FollowDocument,
} from '../src/modules/reels/schemas/follow.schema';
import {
  ReelComment,
  ReelCommentDocument,
} from '../src/modules/reels/schemas/reel-comment.schema';
import {
  ReelLike,
  ReelLikeDocument,
} from '../src/modules/reels/schemas/reel-like.schema';
import {
  Reel,
  ReelDocument,
  ReelStatus,
} from '../src/modules/reels/schemas/reel.schema';
import {
  Status,
  StatusContentType,
  StatusDocument,
} from '../src/modules/status/schemas/status.schema';
import { ServiceProductsService } from '../src/modules/subscriptions/service-products.service';
import { TRANSLATION_SERVICE } from '../src/modules/subscriptions/subscription-services';
import { SubscriptionsService } from '../src/modules/subscriptions/subscriptions.service';
import { TranslationModule } from '../src/modules/translation/translation.module';
import { DELETED_USER_NAME } from '../src/modules/users/deleted-user';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { InsufficientBalanceError } from '../src/modules/wallet/ledger.errors';
import { ReconciliationService } from '../src/modules/wallet/reconciliation.service';
import type { SystemAccountCode } from '../src/modules/wallet/schemas/ledger-account.schema';
import { EntryType } from '../src/modules/wallet/schemas/ledger-entry.schema';
import { WalletService } from '../src/modules/wallet/wallet.service';
import { bootTestApp, TEST_ADMIN_KEY, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

const DEV_CODE = '123456'; // SMS_PROVIDER=none
const DAY = 24 * 60 * 60 * 1000;

const ENV = {
  SMS_PROVIDER: 'none',
  PAYMENT_PROVIDER_WALLET_TOP_UP: 'mock',
  PAYMENT_PROVIDER_TRANSLATION_MINUTES: 'mock',
  PAYMENT_PROVIDER_TRANSLATION_MINUTES_IOS: 'apple',
};

/** The signed data is plain JSON here, as in apple-purchases.e2e-spec.ts. */
class FakeAppleVerifier implements AppleVerifier {
  verifyTransaction(signed: string): Promise<AppleTransaction> {
    return Promise.resolve(JSON.parse(signed) as AppleTransaction);
  }
  verifyNotification(signed: string): Promise<AppleNotification> {
    return Promise.resolve(JSON.parse(signed) as AppleNotification);
  }
}

interface RefundView {
  id: string;
  status: string;
  amountHalalas: number;
  refundedHalalas: number;
  canCancel: boolean;
}

interface AdminRefundView extends RefundView {
  userId: string;
  lines: {
    id: string;
    kind: string;
    paymentId?: string;
    remainingHalalas: number;
  }[];
}

interface DeletionState {
  canDelete: boolean;
  blockers: string[];
  balanceHalalas: number;
  refund: RefundView | null;
  willLose: { translationSeconds: number };
}

type Auth = Pick<TestUser, 'auth'>;

const dataOf = <T>(response: Response): T =>
  (response.body as { data: T }).data;
const errorOf = (response: Response): string =>
  (response.body as { error: string }).error;
const oid = (id: string) => new Types.ObjectId(id);

describe('Account deletion (e2e)', () => {
  let t: TestApp;
  let wallet: WalletService;
  let deletions: Model<AccountDeletionDocument>;
  let users: Model<UserDocument>;
  let payments: Model<PaymentDocument>;
  let pushSpy: jest.SpyInstance;
  const envBefore: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of Object.keys(ENV)) envBefore[key] = process.env[key];
    const appleConfig: AppleConfig = {
      bundleId: 'com.example.e2e',
      appAppleId: 1234567890,
      sandboxUserIds: new Set(),
      production: false,
      problems: [],
    };
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        // In-memory counters, so the routes' own limits leave no keys.
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }]),
        AuthModule,
        AccountDeletionModule,
        TranslationModule,
      ],
      env: ENV,
      override: (builder) =>
        builder
          .overrideProvider(APPLE_CONFIG)
          .useValue(appleConfig)
          .overrideProvider(APPLE_VERIFIER)
          .useClass(FakeAppleVerifier),
    });
    wallet = t.app.get(WalletService);
    deletions = model<AccountDeletionDocument>(AccountDeletion.name);
    users = model<UserDocument>(User.name);
    payments = model<PaymentDocument>(Payment.name);
    pushSpy = jest
      .spyOn(t.app.get(PushService), 'sendToUser')
      .mockResolvedValue(undefined);
  }, 180_000);

  afterAll(async () => {
    await t?.close();
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    pushSpy.mockClear();
  });

  // ── Helpers ────────────────────────────────────────────────────────────

  const model = <T>(name: string) => t.app.get<Model<T>>(getModelToken(name));
  const http = () => request(t.app.getHttpServer());
  const adminPost = (path: string, body: object = {}) =>
    http().post(path).set('x-admin-key', TEST_ADMIN_KEY).send(body);

  const stateOf = async (user: Auth) =>
    dataOf<DeletionState>(
      await http().get('/users/me/deletion').set(user.auth).expect(200),
    );
  const requestRefund = (user: Auth) =>
    http().post('/users/me/deletion/refund').set(user.auth);
  const cancelRefund = (user: Auth) =>
    http().delete('/users/me/deletion/refund').set(user.auth);
  const sendOtp = (user: Auth) =>
    http().post('/users/me/deletion/send-otp').set(user.auth);
  const confirm = (user: Auth, code = DEV_CODE) =>
    http().post('/users/me/deletion/confirm').set(user.auth).send({ code });

  const expectBlocked = async (call: request.Test, blockers: string[]) => {
    const response = await call.expect(409);
    expect(response.body).toMatchObject({
      error: 'ACCOUNT_DELETION_BLOCKED',
      data: { blockers },
    });
  };

  const deleteAccount = async (user: Auth) => {
    await sendOtp(user).expect(200);
    await confirm(user).expect(200);
  };

  /** The cleanup runs in a queued job. */
  const waitForCleanup = async (userId: string) => {
    for (let i = 0; i < 100; i++) {
      const deletion = await deletions.findOne({ user: oid(userId) }).lean();
      if (deletion?.cleanedAt) return deletion;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const deletion = await deletions.findOne({ user: oid(userId) }).lean();
    throw new Error(
      `The cleanup did not finish: ${deletion?.lastError ?? 'it never ran'}`,
    );
  };

  /** Pays with the mock provider, which credits at once. */
  const topUp = async (user: Auth, amountHalalas: number) => {
    const response = await http()
      .post('/ciro-fuel-payment/checkout')
      .set(user.auth)
      .set('Idempotency-Key', randomUUID())
      .send({ amountHalalas })
      .expect(200);
    const payment = dataOf<{ paymentId: string; status: string }>(response);
    expect(payment.status).toBe('completed');
    return payment.paymentId;
  };

  const recordCardRefund = (paymentId: string, amountHalalas: number) =>
    adminPost(`/admin/payments/${paymentId}/refunds`, {
      amountHalalas,
      providerReference: randomUUID(),
      reason: 'The user deletes their account',
    });

  const ownBalance = async (userId: string) =>
    (await wallet.findUserWallet(userId))?.balanceHalalas ?? 0;
  const systemBalance = async (code: SystemAccountCode) =>
    wallet.getBalance(await wallet.getSystemAccount(code));

  const login = async (phoneNumber: string) => {
    await http().post('/auth/send-otp').send({ phoneNumber }).expect(200);
    const data = dataOf<{
      accessToken: string;
      refreshToken: string;
      user: { _id: string; name: string };
    }>(
      await http()
        .post('/auth/verify-otp')
        .send({ phoneNumber, code: DEV_CODE })
        .expect(200),
    );
    return {
      id: data.user._id,
      name: data.user.name,
      refreshToken: data.refreshToken,
      auth: { Authorization: `Bearer ${data.accessToken}` },
    };
  };

  const linkChild = async (parent: TestUser, child: TestUser) => {
    const { code } = dataOf<{ code: string }>(
      await http().post('/family/link-codes').set(parent.auth).expect(200),
    );
    await http()
      .post('/family/link-codes/claim')
      .set(child.auth)
      .send({ code })
      .expect(200);
    await http()
      .post('/family/link-codes/current/confirm')
      .set(parent.auth)
      .expect(200);
  };

  // ── Cases ──────────────────────────────────────────────────────────────

  it('deletes an account with money only after the refund', async () => {
    const user = await createUser(t.app);
    const paymentId = await topUp(user, 5_000);

    expect(await stateOf(user)).toEqual({
      canDelete: false,
      blockers: ['WALLET_NOT_EMPTY'],
      balanceHalalas: 5_000,
      currency: 'SAR',
      refund: null,
      willLose: { translationSeconds: 0 },
    });
    await expectBlocked(sendOtp(user), ['WALLET_NOT_EMPTY']);
    await expectBlocked(confirm(user), ['WALLET_NOT_EMPTY']);

    const refund = dataOf<RefundView>(await requestRefund(user).expect(200));
    expect(refund).toMatchObject({
      status: 'pending',
      amountHalalas: 5_000,
      refundedHalalas: 0,
      canCancel: true,
    });
    // A repeat answers with the same request.
    expect(dataOf<RefundView>(await requestRefund(user).expect(200)).id).toBe(
      refund.id,
    );
    await expectBlocked(confirm(user), ['REFUND_IN_PROGRESS']);

    const started = dataOf<AdminRefundView>(
      await adminPost(`/admin/wallet-refunds/${refund.id}/start`).expect(200),
    );
    expect(started).toMatchObject({
      status: 'processing',
      userId: user.id,
      lines: [{ kind: 'card', paymentId, remainingHalalas: 5_000 }],
    });
    expect(errorOf(await cancelRefund(user).expect(409))).toBe(
      'REFUND_ALREADY_STARTED',
    );
    await recordCardRefund(paymentId, 5_000).expect(200);

    expect(pushSpy).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({ type: PUSH_WALLET_REFUND_COMPLETED }),
    );
    expect(await stateOf(user)).toMatchObject({
      canDelete: true,
      blockers: [],
      refund: { status: 'completed', refundedHalalas: 5_000 },
    });
    await sendOtp(user).expect(200);
    await confirm(user, '000000').expect(400);
    await confirm(user).expect(200);

    // This token names no session, so only the deleted account stops it.
    await http().get('/users/me').set(user.auth).expect(401);
    expect((await wallet.findUserWallet(user.id))?.frozen).toBe(true);
    await waitForCleanup(user.id);
  }, 60_000);

  it('holds the money of a refund, and returns it when the user cancels', async () => {
    const user = await createUser(t.app);
    await topUp(user, 2_000);
    const held = await systemBalance('wallet_refund_holding');

    await requestRefund(user).expect(200);

    expect(await ownBalance(user.id)).toBe(0);
    expect(await systemBalance('wallet_refund_holding')).toBe(held + 2_000);
    const account = await wallet.getOrCreateUserWallet(user.id);
    const elsewhere = await wallet.getSystemAccount('fuel_settlement');
    await expect(
      wallet.runInTransaction((session) =>
        wallet.transfer(
          {
            type: EntryType.CORRECTION,
            fromAccountId: account._id,
            toAccountId: elsewhere,
            amountHalalas: 1,
            idempotencyKey: `e2e-spend:${user.id}`,
            initiator: { kind: 'system' },
          },
          session,
        ),
      ),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);

    expect(
      dataOf<RefundView>(await cancelRefund(user).expect(200)).status,
    ).toBe('cancelled');
    expect(await ownBalance(user.id)).toBe(2_000);
    expect(await systemBalance('wallet_refund_holding')).toBe(held);
    expect(errorOf(await cancelRefund(user).expect(404))).toBe(
      'REFUND_NOT_FOUND',
    );
  }, 60_000);

  it('signs every device out, and frees the number for a new account', async () => {
    const phoneNumber = '+966500000201';
    const phone = await login(phoneNumber);
    const otherPhone = await login(phoneNumber);
    expect(otherPhone.id).toBe(phone.id);
    await http()
      .put('/users/me')
      .set(phone.auth)
      .send({ name: 'Ahmed', bio: 'Hello', email: 'ahmed@example.com' })
      .expect(200);

    await deleteAccount(phone);

    await http().get('/users/me').set(phone.auth).expect(401);
    await http().get('/users/me').set(otherPhone.auth).expect(401);
    await http()
      .post('/auth/refresh')
      .send({ refreshToken: otherPhone.refreshToken })
      .expect(401);
    const old = await users.findById(phone.id).lean();
    expect(old).toMatchObject({
      name: DELETED_USER_NAME,
      phoneNumber: `deleted:${phone.id}`,
      bio: '',
      isPhoneVerified: false,
      deletedAt: expect.any(Date) as Date,
    });
    expect(old?.email).toBeUndefined();
    expect(old?.ciroId).toBeUndefined();

    const again = await login(phoneNumber);
    expect(again.id).not.toBe(phone.id);
    expect(again.name).not.toBe('Ahmed');
    expect(await stateOf(again)).toMatchObject({
      canDelete: true,
      balanceHalalas: 0,
      refund: null,
    });
    await waitForCleanup(phone.id);
    // The cleanup of the old account leaves the new one alone.
    await http().get('/users/me').set(again.auth).expect(200);
  }, 60_000);

  it('removes cars, reels and statuses, and keeps chats without a name', async () => {
    const user = await createUser(t.app, 'Leaving');
    const other = await createUser(t.app, 'Staying');
    const userId = oid(user.id);
    const otherId = oid(other.id);

    // Cars: their own, and one of the other user that they drive.
    const cars = model<CarDocument>(Car.name);
    const ownerDrivers = model<OwnerDriversDocument>(OwnerDrivers.name);
    const addCar = async (owner: TestUser, licensePlate: string) =>
      dataOf<{ id: string }>(
        await http()
          .post('/cars')
          .set(owner.auth)
          .send({
            brand: 'Toyota',
            model: 'Camry',
            licensePlate,
            vehicleCategory: 'sedan',
            fuelType: 'gasoline_95',
            lifeTimeKilometers: 1_000,
            tankCapacity: 60,
          })
          .expect(201),
      ).id;
    const ownCar = await addCar(user, 'ABD4001');
    const drivenCar = await addCar(other, 'ABD4002');
    await cars.updateOne(
      { _id: oid(drivenCar) },
      { $set: { drivers: [userId] } },
    );
    await ownerDrivers.create({ owner: otherId, drivers: [userId] });

    // Reels: one of each, and the user's activity on the other's.
    const reels = model<ReelDocument>(Reel.name);
    const reelOf = (creatorId: Types.ObjectId, counters: object = {}) =>
      reels.create({
        creatorId,
        videoUrl: 'https://cdn.example.com/reel.mp4',
        status: ReelStatus.PUBLISHED,
        ...counters,
      });
    const ownReel = await reelOf(userId);
    const otherReel = await reelOf(otherId, {
      likesCount: 1,
      commentsCount: 1,
    });
    const comments = model<ReelCommentDocument>(ReelComment.name);
    await model<ReelLikeDocument>(ReelLike.name).create({
      userId,
      videoId: otherReel._id,
    });
    await comments.create({
      videoId: otherReel._id,
      authorId: userId,
      text: 'Nice',
    });
    await model<FollowDocument>(Follow.name).create({
      followerId: userId,
      followeeId: otherId,
    });
    await users.updateOne(
      { _id: otherId },
      { $set: { totalLikes: 1, followersCount: 1 } },
    );

    // Statuses: one of each, and the user viewed the other's.
    const statuses = model<StatusDocument>(Status.name);
    const statusOf = (authorId: Types.ObjectId, viewers: Types.ObjectId[]) =>
      statuses.create({
        authorId,
        clientStatusId: randomUUID(),
        contentType: StatusContentType.TEXT,
        textContent: 'Hello',
        expiresAt: new Date(Date.now() + DAY),
        views: viewers.map((viewer) => ({
          userId: viewer,
          viewedAt: new Date(),
        })),
      });
    const ownStatus = await statusOf(userId, []);
    const otherStatus = await statusOf(otherId, [userId]);

    // Chats: a private room, and a group the user is the only admin of.
    const rooms = model<ChatRoomDocument>(ChatRoom.name);
    const messages = model<MessageDocument>(Message.name);
    const privateRoom = await rooms.create({
      participants: [userId, otherId],
      type: ChatRoomType.PRIVATE,
    });
    await messages.create({
      chatRoomId: privateRoom._id,
      senderId: userId,
      content: 'See you tomorrow',
    });
    const group = await rooms.create({
      participants: [userId, otherId],
      type: ChatRoomType.GROUP,
      name: 'Friends',
      admins: [user.phoneNumber],
    });
    await messages.create({
      chatRoomId: group._id,
      senderId: userId,
      messageType: MessageType.SYSTEM,
      content: `${user.phoneNumber} added ${other.phoneNumber}`,
    });

    await deleteAccount(user);
    const deletion = await waitForCleanup(user.id);
    expect(deletion.phoneNumber).toBeUndefined();
    expect(deletion.avatarUrl).toBeUndefined();

    expect((await cars.findById(ownCar).lean())?.deletedAt).toBeInstanceOf(
      Date,
    );
    const stillThere = await cars.findById(drivenCar).lean();
    expect(stillThere?.deletedAt).toBeUndefined();
    expect(stillThere?.drivers).toEqual([]);
    expect(
      (await ownerDrivers.findOne({ owner: otherId }).lean())?.drivers,
    ).toEqual([]);

    expect(await reels.findById(ownReel._id).lean()).toBeNull();
    expect(await reels.findById(otherReel._id).lean()).toMatchObject({
      likesCount: 0,
      commentsCount: 0,
    });
    expect(await comments.countDocuments({ videoId: otherReel._id })).toBe(0);
    expect(await users.findById(otherId).lean()).toMatchObject({
      totalLikes: 0,
      followersCount: 0,
    });

    expect(await statuses.findById(ownStatus._id).lean()).toBeNull();
    expect((await statuses.findById(otherStatus._id).lean())?.views).toEqual(
      [],
    );

    const messagesIn = async (roomId: unknown) =>
      dataOf<
        {
          content: string;
          senderId: { name: string; phoneNumber: string } | null;
        }[]
      >(
        await http()
          .get(`/chat/rooms/${String(roomId)}/messages?limit=50`)
          .set(other.auth)
          .expect(200),
      );
    const history = await messagesIn(privateRoom._id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      content: 'See you tomorrow',
      senderId: {
        name: DELETED_USER_NAME,
        phoneNumber: `deleted:${user.id}`,
      },
    });
    expect((await messagesIn(group._id)).map((m) => m.content)).toEqual(
      expect.arrayContaining([
        `${DELETED_USER_NAME} added ${other.phoneNumber}`,
        `${other.phoneNumber} is now an admin (${DELETED_USER_NAME} left the group)`,
      ]),
    );
    const groupNow = await rooms.findById(group._id).lean();
    expect(groupNow?.participants.map(String)).toEqual([other.id]);
    expect(groupNow?.admins).toEqual([other.phoneNumber]);
    const chatList = await http()
      .get('/chat/rooms?limit=20')
      .set(other.auth)
      .expect(200);
    expect(JSON.stringify(chatList.body)).not.toContain(user.phoneNumber);
  }, 90_000);

  it('refuses a parent, and returns the allowance of a deleted child', async () => {
    const parent = await createUser(t.app, 'Mama');
    const child = await createUser(t.app, 'Sara');
    // The child's own money, from before the link. Linking freezes it.
    const paymentId = await topUp(child, 1_000);
    await linkChild(parent, child);
    const allowance = await wallet.findChildAccount(child.id);
    const funding = await wallet.getSystemAccount('simulation_funding');
    await wallet.runInTransaction((session) =>
      wallet.transfer(
        {
          type: EntryType.SIMULATED_FUNDING,
          fromAccountId: funding,
          toAccountId: allowance!._id,
          amountHalalas: 700,
          idempotencyKey: `e2e-allowance:${child.id}`,
          initiator: { kind: 'simulation' },
        },
        session,
      ),
    );

    await expectBlocked(sendOtp(parent), ['ACCOUNT_IS_PARENT']);
    await expectBlocked(confirm(parent), ['ACCOUNT_IS_PARENT']);

    // The child gets only their own money back.
    expect(await stateOf(child)).toMatchObject({
      blockers: ['WALLET_NOT_EMPTY'],
      balanceHalalas: 1_000,
    });
    await requestRefund(child).expect(200);
    await recordCardRefund(paymentId, 1_000).expect(200);
    await deleteAccount(child);

    expect(await ownBalance(parent.id)).toBe(700);
    expect(await wallet.getBalance(allowance!._id)).toBe(0);
    expect((await wallet.findUserWallet(child.id))?.frozen).toBe(true);
    expect(pushSpy).toHaveBeenCalledWith(
      parent.id,
      expect.objectContaining({ type: 'allowance.childAccountDeleted' }),
      expect.anything(),
    );
    expect(await stateOf(parent)).toMatchObject({
      blockers: ['WALLET_NOT_EMPTY'],
      balanceHalalas: 700,
    });
    await waitForCleanup(child.id);
    // Unlinking opens the child's wallet; the cleanup leaves it frozen.
    expect((await wallet.findUserWallet(child.id))?.frozen).toBe(true);
  }, 60_000);

  it('does not refund a parent before the children are unlinked', async () => {
    const parent = await createUser(t.app, 'Baba');
    const child = await createUser(t.app, 'Omar');
    await topUp(parent, 1_000);
    await linkChild(parent, child);

    await expectBlocked(requestRefund(parent), ['ACCOUNT_IS_PARENT']);
    await expectBlocked(sendOtp(parent), [
      'WALLET_NOT_EMPTY',
      'ACCOUNT_IS_PARENT',
    ]);
    expect(await ownBalance(parent.id)).toBe(1_000);
  }, 60_000);

  it('keeps a refund open until all of it is paid back, also when nobody started it', async () => {
    const user = await createUser(t.app);
    const paymentId = await topUp(user, 5_000);
    const paidByBank = await systemBalance('bank_payouts');
    const refund = dataOf<RefundView>(await requestRefund(user).expect(200));

    // Nobody called `start`: the money left anyway, so it is recorded.
    await recordCardRefund(paymentId, 2_000).expect(200);
    expect(await stateOf(user)).toMatchObject({
      blockers: ['REFUND_IN_PROGRESS'],
      refund: {
        status: 'processing',
        refundedHalalas: 2_000,
        canCancel: false,
      },
    });
    await cancelRefund(user).expect(409);

    const { items } = dataOf<{ items: AdminRefundView[] }>(
      await http()
        .get('/admin/wallet-refunds?status=processing')
        .set('x-admin-key', TEST_ADMIN_KEY)
        .expect(200),
    );
    const line = items.find(({ id }) => id === refund.id)!.lines[0];
    expect(line.remainingHalalas).toBe(3_000);
    const bankTransfer = (amountHalalas: number, reference: string) =>
      adminPost(`/admin/wallet-refunds/${refund.id}/bank-transfer`, {
        lineId: line.id,
        amountHalalas,
        reference,
      });

    expect(errorOf(await bankTransfer(3_001, 'TRF-1').expect(409))).toBe(
      'REFUND_EXCEEDS_REQUEST',
    );
    await bankTransfer(3_000, 'TRF-2').expect(200);
    // The same reference is recorded once.
    await bankTransfer(3_000, 'TRF-2').expect(200);

    expect(await systemBalance('bank_payouts')).toBe(paidByBank + 3_000);
    expect(await stateOf(user)).toMatchObject({
      canDelete: true,
      refund: { status: 'completed', refundedHalalas: 5_000 },
    });
    await http().get('/admin/wallet-refunds').set(user.auth).expect(401);
  }, 60_000);

  it('sends money that arrives after the deletion to review', async () => {
    const products = t.app.get(ServiceProductsService);
    const pack = await products.create(
      {
        service: TRANSLATION_SERVICE,
        name: '30 minutes',
        type: 'pack',
        units: 1_800,
        priceHalalas: 900,
        appleProductId: 'e2e.minutes.30',
      },
      new Types.ObjectId().toHexString(),
    );
    const user = await createUser(t.app);
    // Two abandoned checkouts. They do not stop the deletion.
    const [checkout] = await payments.create([
      {
        _id: randomUUID(),
        user: user.id,
        purpose: 'wallet_top_up',
        amountHalalas: 1_500,
        provider: 'edfapay',
        status: PaymentStatus.PENDING,
        idempotencyKey: randomUUID(),
        orderId: randomUUID(),
        payerEmail: 'payer@example.com',
      },
    ]);
    const onIphone = dataOf<{
      paymentId: string;
      next: { accountToken: string };
    }>(
      await http()
        .post('/translation/purchases')
        .set(user.auth)
        .set('Idempotency-Key', randomUUID())
        .send({ packageId: pack.id, shownPriceHalalas: 900, platform: 'ios' })
        .expect(200),
    );

    await deleteAccount(user);
    await waitForCleanup(user.id);

    await t.app.get(PaymentsService).applyStatusCheck(checkout, {
      outcome: 'paid',
      providerStatus: 'SETTLED',
      providerTransactionId: randomUUID(),
      amountHalalas: 1_500,
      currency: 'SAR',
    });
    const lateTopUp = await payments.findById(checkout._id).lean();
    expect(lateTopUp).toMatchObject({
      status: PaymentStatus.NEEDS_REVIEW,
      reviewReason: 'handler_failed',
      reviewNote: expect.stringContaining('ACCOUNT_DELETED') as string,
    });
    expect(lateTopUp?.payerEmail).toBeUndefined();
    expect(await ownBalance(user.id)).toBe(0);
    // Staff refund it in full and record it, as any payment in review.
    expect(
      dataOf<{ status: string }>(
        await recordCardRefund(checkout._id, 1_500).expect(200),
      ).status,
    ).toBe(PaymentStatus.REFUNDED);

    // Ask to Buy: a parent approves the purchase after the deletion.
    const transaction: AppleTransaction = {
      transactionId: `e2e-${randomUUID()}`,
      productId: 'e2e.minutes.30',
      environment: 'Sandbox',
      appAccountToken: onIphone.next.accountToken,
      type: 'Consumable',
      quantity: 1,
      price: 9_990,
      currency: 'SAR',
    };
    const notify = (notificationType: string, signed: AppleTransaction) =>
      http()
        .post('/payments/webhook/apple')
        .send({
          signedPayload: JSON.stringify({
            notificationType,
            notificationUUID: randomUUID(),
            environment: 'Sandbox',
            signedTransactionInfo: JSON.stringify(signed),
          }),
        })
        .expect(200);
    await notify('ONE_TIME_CHARGE', transaction);
    expect(await payments.findById(onIphone.paymentId).lean()).toMatchObject({
      status: PaymentStatus.NEEDS_REVIEW,
      reviewNote: expect.stringContaining('Only Apple can refund') as string,
    });
    expect(
      (
        await t.app
          .get(SubscriptionsService)
          .getBalance(user.id, TRANSLATION_SERVICE)
      ).balanceUnits,
    ).toBe(0);
    await notify('REFUND', { ...transaction, revocationDate: Date.now() });
    expect(await payments.findById(onIphone.paymentId).lean()).toMatchObject({
      status: PaymentStatus.REFUNDED,
    });
  }, 60_000);

  it('finishes a deletion that stopped after the account was closed', async () => {
    const phone = await login('+966500000202');
    const cleanup = t.app.get(AccountCleanupService);
    const stopped = new Error('The server stopped');
    const access = jest
      .spyOn(t.app.get(AuthService), 'endAllAccess')
      .mockRejectedValueOnce(stopped);
    const enqueue = jest
      .spyOn(cleanup, 'enqueue')
      .mockRejectedValueOnce(stopped);
    const activeSessions = () =>
      model<AuthSessionDocument>(AuthSession.name).countDocuments({
        userId: oid(phone.id),
        status: 'active',
      });

    try {
      await deleteAccount(phone);
      expect(await activeSessions()).toBe(1);
      expect(await deletions.findOne({ user: oid(phone.id) }).lean()).toEqual(
        expect.objectContaining({ cleanedAt: null, doneSteps: [] }),
      );

      await cleanup.sweep();
      await waitForCleanup(phone.id);

      expect(await activeSessions()).toBe(0);
      await http().get('/users/me').set(phone.auth).expect(401);
    } finally {
      access.mockRestore();
      enqueue.mockRestore();
    }
  }, 60_000);

  it('deletes for a person who asks by email, with a code to their phone', async () => {
    const user = await createUser(t.app);
    const { phoneNumber } = (await users.findById(user.id).lean())!;
    const path = '/admin/account-deletions';
    await http().post(`${path}/send-otp`).send({ phoneNumber }).expect(401);
    await adminPost(`${path}/send-otp`, {
      phoneNumber: '+966599999999',
    }).expect(404);

    await adminPost(`${path}/send-otp`, { phoneNumber }).expect(200);
    await adminPost(`${path}/confirm`, { phoneNumber, code: '000000' }).expect(
      400,
    );
    expect(await deletions.exists({ user: oid(user.id) })).toBeNull();

    await adminPost(`${path}/confirm`, { phoneNumber, code: DEV_CODE }).expect(
      200,
    );
    await waitForCleanup(user.id);
    expect(await users.findOne({ phoneNumber })).toBeNull();
    await http().get('/users/me/deletion').set(user.auth).expect(401);
  }, 60_000);

  it('needs a logged-in user', async () => {
    await http().get('/users/me/deletion').expect(401);
    await http().post('/users/me/deletion/refund').expect(401);
    await http().delete('/users/me/deletion/refund').expect(401);
    await http().post('/users/me/deletion/send-otp').expect(401);
    await http()
      .post('/users/me/deletion/confirm')
      .send({ code: DEV_CODE })
      .expect(401);
  });

  it('keeps the ledger whole', async () => {
    const report = await t.app.get(ReconciliationService).run();
    expect(report.mismatches).toEqual([]);
    expect(report.status).toBe('ok');
  });
});
