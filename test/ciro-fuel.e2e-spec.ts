import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getModelToken } from '@nestjs/mongoose';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { OpsAlertModule } from '../src/common/ops-alert/ops-alert.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { RedisModule } from '../src/modules/redis/redis.module';
import { WalletModule } from '../src/modules/wallet/wallet.module';
import { WalletService } from '../src/modules/wallet/wallet.service';
import { EntryType } from '../src/modules/wallet/schemas/ledger-entry.schema';
import { CarsModule } from '../src/modules/ciro-fuel/cars/cars.module';
import { StationsModule } from '../src/modules/ciro-fuel/stations/stations.module';
import { FuelPricesModule } from '../src/modules/ciro-fuel/fuel-prices/fuel-prices.module';
import { PaymentVerificationsModule } from '../src/modules/ciro-fuel/payment-verifications/payment-verifications.module';
import { DriverInvitationsModule } from '../src/modules/ciro-fuel/driver-invitations/driver-invitations.module';
import { CiroFuelTransactionsModule } from '../src/modules/ciro-fuel/ciro-fuel-transactions/ciro-fuel-transactions.module';
import { CiroFuelTransaction } from '../src/modules/ciro-fuel/ciro-fuel-transactions/schemas/ciro-fuel-transaction.schema';
import { PaymentVerification } from '../src/modules/ciro-fuel/payment-verifications/schemas/payment-verification.schema';
import { PAYMENT_VERIFICATION_UPLOAD_DIR } from '../src/modules/ciro-fuel/payment-verifications/consts/payment-verification.constants';
import { bootTestApp, TEST_ADMIN_KEY, TestApp } from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

// A 1x1 JPEG: starts with the JPEG magic bytes the image check looks for.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

const STATION = { lng: 46.6753, lat: 24.7136 };
const TAG = '04A2B3C4D5E6F7';

describe('Ciro Fuel session (e2e)', () => {
  let t: TestApp;
  let owner: TestUser;
  let driver: TestUser;
  let stranger: TestUser;
  let paymentModel: Model<PaymentVerification>;
  let txModel: Model<CiroFuelTransaction>;
  let server: Parameters<typeof request>[0];
  let wallet: WalletService;
  let plateSeq = 0;
  /** Admin routes sit behind the class JWT guard too: a JWT and the key. */
  let admin: Record<string, string>;

  beforeAll(async () => {
    t = await bootTestApp({
      imports: [
        OpsAlertModule,
        RedisModule,
        AuthModule,
        WalletModule,
        CarsModule,
        StationsModule,
        FuelPricesModule,
        PaymentVerificationsModule,
        CiroFuelTransactionsModule,
        DriverInvitationsModule,
      ],
      env: {
        CIRO_FUEL_PAYMENT_VERIFICATION_SESSION_TTL_MS: '600000',
        CIRO_FUEL_STATION_RADIUS_M: '75',
      },
      override: (b) =>
        b.overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }),
    });
    server = t.app.getHttpServer();
    paymentModel = t.app.get(getModelToken(PaymentVerification.name));
    txModel = t.app.get(getModelToken(CiroFuelTransaction.name));
    wallet = t.app.get(WalletService);

    owner = await createUser(t.app, 'Owner');
    driver = await createUser(t.app, 'Driver');
    stranger = await createUser(t.app, 'Stranger');
    const ops = await createUser(t.app, 'Ops');
    admin = { ...ops.auth, 'x-admin-key': TEST_ADMIN_KEY };

    await request(server)
      .put('/fuel-prices')
      .set(admin)
      .send({
        gasoline_91: 2.18,
        gasoline_95: 2.33,
        gasoline_98: 2.7,
        diesel: 1.66,
        kerosene: 1.04,
      })
      .expect(200);

    await request(server)
      .post('/stations')
      .set(admin)
      .send({
        name: 'Ciro Station',
        lat: STATION.lat,
        lng: STATION.lng,
        fuelTypes: ['gasoline_91', 'gasoline_95'],
        address: 'Olaya',
      })
      .expect(201);

    const account = await wallet.getOrCreateUserWallet(owner.id);
    const funding = await wallet.getSystemAccount('simulation_funding');
    await wallet.runInTransaction((s) =>
      wallet.transfer(
        {
          type: EntryType.SIMULATED_FUNDING,
          fromAccountId: funding,
          toAccountId: account._id,
          amountHalalas: 100_000,
          idempotencyKey: `fuel-session-e2e:${owner.id}`,
          initiator: { kind: 'simulation' },
        },
        s,
      ),
    );
    mkdirSync(PAYMENT_VERIFICATION_UPLOAD_DIR, { recursive: true });
    writeFileSync(join(PAYMENT_VERIFICATION_UPLOAD_DIR, '.keep'), '');
  }, 180_000);

  afterAll(async () => {
    await t?.close();
  });

  /** A fresh car owned by `who` (the JWT user), paired with a unique tag. */
  async function newCar(
    over: Record<string, unknown> = {},
    tag = `${TAG}${plateSeq}`,
    who: TestUser = owner,
  ): Promise<{ id: string; tag: string }> {
    const letters = ['ABD', 'EGH', 'JKL', 'NRS', 'TUV', 'XZA'][plateSeq % 6];
    plateSeq++;
    const res = await request(server)
      .post('/cars')
      .set(who.auth)
      .send({
        brand: 'Toyota',
        model: 'Camry',
        licensePlate: `${letters}${1000 + plateSeq}`,
        vehicleCategory: 'sedan',
        fuelType: 'gasoline_95',
        lifeTimeKilometers: 152000,
        tankCapacity: 60,
        ...over,
      });
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    const id = (res.body.data as { id: string }).id;
    await request(server)
      .put(`/cars/admin/${id}`)
      .set(admin)
      .send({ nfcId: tag })
      .expect(200);
    return { id, tag };
  }

  const start = (u: TestUser, nfcId: string, over = {}) =>
    request(server)
      .post('/payment-verification')
      .set(u.auth)
      .send({ nfcId, lat: STATION.lat, lng: STATION.lng, ...over });

  async function runToAfter(
    u: TestUser,
    id: string,
    pump: Record<string, string> = {
      fuelType: 'gasoline_95',
      liters: '44.72',
      unitPrice: '2.33',
      totalAmount: '104.20',
    },
    // The tank level before fueling: 60 - 10 + 5% leaves room for 44.72 L.
    levelBefore = '10',
  ) {
    await request(server)
      .post(`/payment-verification/${id}/dashboard-before`)
      .set(u.auth)
      .field('odometerKm', '152340')
      .field('distanceToEmptyKm', '80')
      .field('ocrRaw', 'ODO 152340 DTE 80')
      .attach('file', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .expect(200);
    await request(server)
      .post(`/payment-verification/${id}/pump-reading`)
      .set(u.auth)
      .field('ocrRaw', 'SALE 104.20')
      .field(pump)
      .attach('file', JPEG, { filename: 'b.jpg', contentType: 'image/jpeg' })
      .expect(200);
    await request(server)
      .post(`/payment-verification/${id}/dashboard-after`)
      .set(u.auth)
      .field('currentTankLevelLiters', levelBefore)
      .field('odometerKm', '152342')
      .field('distanceToEmptyKm', '610')
      .field('ocrRaw', 'ODO 152342 DTE 610')
      .attach('file', JPEG, { filename: 'c.jpg', contentType: 'image/jpeg' })
      .expect(200);
  }

  it('happy path: start, three steps, complete -> accepted with fuelTransaction', async () => {
    const car = await newCar();
    const started = await start(owner, car.tag).expect(201);
    const id = (started.body.data as { id: string }).id;
    expect(started.body.data.status).toBe('nfc-scanned');
    expect(started.body.data.readings).toEqual({});

    await runToAfter(owner, id);

    const done = await request(server)
      .post(`/payment-verification/${id}/complete`)
      .set(owner.auth)
      .expect(200);
    expect(done.body.data.status).toBe('accepted');
    expect(done.body.data.calculatedTotalAmount).toBe(104.2);
    expect(done.body.data.fuelTransaction).toMatchObject({
      status: expect.stringMatching(/pending|processing|completed/),
      amountPaid: 104.2,
      failureReason: null,
    });

    const got = await request(server)
      .get(`/payment-verification/${id}`)
      .set(owner.auth)
      .expect(200);
    expect(got.body.data.fuelTransaction.id).toBe(
      done.body.data.fuelTransaction.id,
    );
    expect(got.body.data.readings).toEqual({
      before: { odometerKm: 152340, distanceToEmptyKm: 80 },
      after: { odometerKm: 152342, distanceToEmptyKm: 610 },
    });
    expect(JSON.stringify(got.body)).not.toContain('ocrRaw');

    const stored = await paymentModel.findById(id).lean();
    expect(stored?.ocrRawBefore).toBe('ODO 152340 DTE 80');
    expect(stored?.ocrRawPump).toBe('SALE 104.20');
    expect(stored?.ocrRawAfter).toBe('ODO 152342 DTE 610');
  }, 60_000);

  it('GET /payment-verification/active returns the open session, then null', async () => {
    const car = await newCar();
    await request(server)
      .get('/payment-verification/active')
      .set(driver.auth)
      .expect(200)
      .expect((r) => expect(r.body.data).toBeNull());

    await request(server)
      .put(`/cars/${car.id}`)
      .set(owner.auth)
      .send({})
      .expect(200);
    await t.app
      .get(getModelToken('Car'))
      .updateOne(
        { _id: car.id },
        { $push: { drivers: new Types.ObjectId(driver.id) } },
      );

    const started = await start(driver, car.tag).expect(201);
    const id = (started.body.data as { id: string }).id;
    const active = await request(server)
      .get('/payment-verification/active')
      .set(driver.auth)
      .expect(200);
    expect(active.body.data.id).toBe(id);

    await paymentModel.updateOne({ _id: id }, { $set: { status: 'expired' } });
    await request(server)
      .get('/payment-verification/active')
      .set(driver.auth)
      .expect(200)
      .expect((r) => expect(r.body.data).toBeNull());
  });

  it.each([
    [
      'unit-price-mismatch',
      {
        fuelType: 'gasoline_95',
        liters: '44.72',
        unitPrice: '2.18',
        totalAmount: '97.49',
      },
    ],
    [
      'total-amount-mismatch',
      {
        fuelType: 'gasoline_95',
        liters: '44.72',
        unitPrice: '2.33',
        totalAmount: '100.00',
      },
    ],
    [
      'car-fuel-type-mismatch',
      {
        fuelType: 'gasoline_91',
        liters: '10',
        unitPrice: '2.18',
        totalAmount: '21.80',
      },
    ],
    [
      'station-fuel-type-unsupported',
      {
        fuelType: 'diesel',
        liters: '10',
        unitPrice: '1.66',
        totalAmount: '16.60',
      },
    ],
    [
      'fuel-volume-exceeds-tank-capacity',
      {
        fuelType: 'gasoline_95',
        liters: '61',
        unitPrice: '2.33',
        totalAmount: '142.13',
      },
    ],
  ])(
    'rejects with %s',
    async (reason, pump) => {
      const car = await newCar();
      const id = (
        (await start(owner, car.tag).expect(201)).body.data as { id: string }
      ).id;
      await runToAfter(owner, id, pump);
      const done = await request(server)
        .post(`/payment-verification/${id}/complete`)
        .set(owner.auth)
        .expect(200);
      expect(done.body.data.status).toBe('rejected');
      expect(done.body.data.rejectionReasons).toContain(reason);
      expect(done.body.data.fuelTransaction).toBeUndefined();
    },
    60_000,
  );

  it('a low wallet gives a failed transaction with INSUFFICIENT_BALANCE', async () => {
    const poor = await createUser(t.app, 'Poor owner');
    const car = await newCar({}, undefined, poor);
    const id = (
      (await start(poor, car.tag).expect(201)).body.data as { id: string }
    ).id;
    await runToAfter(poor, id);
    await request(server)
      .post(`/payment-verification/${id}/complete`)
      .set(poor.auth)
      .expect(200);

    let tx: { status: string; failureReason?: string } | null = null;
    for (let i = 0; i < 40; i++) {
      const got = await request(server)
        .get(`/payment-verification/${id}`)
        .set(poor.auth);
      tx = got.body.data.fuelTransaction;
      if (tx && tx.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(tx).toMatchObject({
      status: 'failed',
      failureReason: 'INSUFFICIENT_BALANCE',
    });
  }, 60_000);

  it('rejects with fuel-volume-exceeds-tank-space when the tank was not that empty', async () => {
    const car = await newCar();
    const id = (
      (await start(owner, car.tag).expect(201)).body.data as { id: string }
    ).id;
    // 60 L tank, 45 L before: only 18 L (with the 5% tolerance) fit.
    await runToAfter(owner, id, undefined, '45');
    const done = await request(server)
      .post(`/payment-verification/${id}/complete`)
      .set(owner.auth)
      .expect(200);
    expect(done.body.data.status).toBe('rejected');
    expect(done.body.data.rejectionReasons).toEqual([
      'fuel-volume-exceeds-tank-space',
    ]);
  }, 60_000);

  it('410 after the TTL, with FUEL_SESSION_EXPIRED', async () => {
    const car = await newCar();
    const id = (
      (await start(owner, car.tag).expect(201)).body.data as { id: string }
    ).id;
    await paymentModel.updateOne(
      { _id: id },
      { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
      { timestamps: false },
    );
    const res = await request(server)
      .post(`/payment-verification/${id}/dashboard-before`)
      .set(owner.auth)
      .attach('file', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .expect(410);
    expect(res.body.error).toBe('FUEL_SESSION_EXPIRED');
  });

  it('a step out of order is 409 FUEL_STEP_OUT_OF_ORDER', async () => {
    const car = await newCar();
    const id = (
      (await start(owner, car.tag).expect(201)).body.data as { id: string }
    ).id;
    const res = await request(server)
      .post(`/payment-verification/${id}/pump-reading`)
      .set(owner.auth)
      .field({
        fuelType: 'gasoline_95',
        liters: '10',
        unitPrice: '2.33',
        totalAmount: '23.30',
      })
      .attach('file', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .expect(409);
    expect(res.body.error).toBe('FUEL_STEP_OUT_OF_ORDER');
  });

  it('start errors carry stable codes', async () => {
    const car = await newCar();
    await start(owner, 'DOESNOTEXIST')
      .expect(404)
      .expect((r) => expect(r.body.error).toBe('FUEL_CAR_NOT_FOUND'));
    await start(stranger, car.tag)
      .expect(403)
      .expect((r) => expect(r.body.error).toBe('FUEL_NOT_CAR_DRIVER'));
    await start(owner, car.tag, { lat: 24.9, lng: 46.9 })
      .expect(404)
      .expect((r) => expect(r.body.error).toBe('FUEL_NO_STATION_NEARBY'));
    await start(owner, car.tag).expect(201);
    await start(owner, car.tag)
      .expect(409)
      .expect((r) => expect(r.body.error).toBe('FUEL_CAR_SESSION_ACTIVE'));
  });

  it('the tag id is matched trimmed and case-insensitively (B-10)', async () => {
    const car = await newCar({}, `${TAG}ZZ`);
    await start(owner, `  ${car.tag.toLowerCase()} `).expect(201);
  });

  it('only the session driver can read the image, and it is served as a JPEG', async () => {
    const car = await newCar();
    const id = (
      (await start(owner, car.tag).expect(201)).body.data as { id: string }
    ).id;
    await request(server)
      .post(`/payment-verification/${id}/dashboard-before`)
      .set(owner.auth)
      .attach('file', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .expect(200);
    const img = await request(server)
      .get(`/payment-verification/${id}/images/dashboard-before`)
      .set(owner.auth)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(img.headers['content-type']).toContain('image/jpeg');
    expect((img.body as Buffer).subarray(0, 3)).toEqual(
      Buffer.from([0xff, 0xd8, 0xff]),
    );
    await request(server)
      .get(`/payment-verification/${id}/images/dashboard-before`)
      .set(stranger.auth)
      .expect(404);
  });

  it('GET /cars/:id is reachable and /cars/by-tag/:nfcId needs the admin key (B-04)', async () => {
    const car = await newCar();
    const byId = await request(server)
      .get(`/cars/${car.id}`)
      .set(owner.auth)
      .expect(200);
    expect(byId.body.data.id).toBe(car.id);
    await request(server).get(`/cars/by-tag/${car.tag}`).expect(401);
    await request(server).get(`/cars/by-tag/${car.tag}`).set(admin).expect(200);
  });

  it('keeps the transaction unique per session', async () => {
    const car = await newCar();
    const id = (
      (await start(owner, car.tag).expect(201)).body.data as { id: string }
    ).id;
    await runToAfter(owner, id);
    await request(server)
      .post(`/payment-verification/${id}/complete`)
      .set(owner.auth)
      .expect(200);
    await request(server)
      .post(`/payment-verification/${id}/complete`)
      .set(owner.auth)
      .expect(200);
    expect(await txModel.countDocuments({ paymentVerification: id })).toBe(1);
  }, 60_000);

  describe('cancel (B-14) and wallet hint (B-15)', () => {
    it('cancel frees the car, is idempotent, and is final sessions-only 409', async () => {
      const me = await createUser(t.app, 'Cancel owner');
      const car = await newCar({}, undefined, me);
      const started = await start(me, car.tag).expect(201);
      const id = (started.body.data as { id: string }).id;

      // A second start is blocked while the session is open.
      await start(me, car.tag).expect(409);

      const canceled = await request(server)
        .post(`/payment-verification/${id}/cancel`)
        .set(me.auth)
        .expect(200);
      expect(canceled.body.data.status).toBe('canceled');
      // Again: same answer.
      await request(server)
        .post(`/payment-verification/${id}/cancel`)
        .set(me.auth)
        .expect(200);
      // No longer the open session, and the car can start again.
      await request(server)
        .get('/payment-verification/active')
        .set(me.auth)
        .expect(200)
        .expect((r) => expect(r.body.data).toBeNull());
      const again = await start(me, car.tag).expect(201);
      const id2 = (again.body.data as { id: string }).id;
      expect(id2).not.toBe(id);

      // Only the session's driver can cancel it.
      await request(server)
        .post(`/payment-verification/${id2}/cancel`)
        .set(stranger.auth)
        .expect(404);

      // A finished session cannot be canceled.
      await runToAfter(me, id2);
      await request(server)
        .post(`/payment-verification/${id2}/complete`)
        .set(me.auth)
        .expect(200);
      await request(server)
        .post(`/payment-verification/${id2}/cancel`)
        .set(me.auth)
        .expect(409)
        .expect((r) => expect(r.body.error).toBe('FUEL_SESSION_COMPLETE'));
    }, 60_000);

    it('start says whether the owner wallet covers a full tank, never the balance', async () => {
      const small = await newCar({ tankCapacity: 1 });
      const ok = await start(owner, small.tag).expect(201);
      expect(ok.body.data.ownerWalletCoversFullTank).toBe(true);
      expect(JSON.stringify(ok.body)).not.toMatch(/balance/i);

      const poor = await createUser(t.app, 'Hint poor owner');
      const car = await newCar({}, undefined, poor);
      const low = await start(poor, car.tag).expect(201);
      expect(low.body.data.ownerWalletCoversFullTank).toBe(false);

      // Only the start response carries it.
      const id = (low.body.data as { id: string }).id;
      const got = await request(server)
        .get(`/payment-verification/${id}`)
        .set(poor.auth)
        .expect(200);
      expect(got.body.data).not.toHaveProperty('ownerWalletCoversFullTank');
    }, 60_000);
  });

  describe('auth and ownership (B-03)', () => {
    it('401 without a JWT on every fuel area', async () => {
      const car = await newCar();
      for (const path of [
        `/cars/${car.id}`,
        '/cars/me',
        '/cars/driving',
        '/ciro-fuel-transactions/me',
        '/driver-invitations/received',
        '/stations',
        '/fuel-prices',
        '/payment-verification/active',
      ]) {
        await request(server).get(path).expect(401);
      }
      await request(server).post('/cars').send({}).expect(401);
    });

    it('admin owner lists need x-admin-key; a JWT user only sees their own', async () => {
      const car = await newCar();
      await request(server)
        .get(`/cars/admin/owner/${owner.id}`)
        .set(stranger.auth)
        .expect(401);
      await request(server)
        .get(`/ciro-fuel-transactions/admin/owner/${owner.id}`)
        .set(stranger.auth)
        .expect(401);
      const adminList = await request(server)
        .get(`/cars/admin/owner/${owner.id}`)
        .set(admin)
        .expect(200);
      expect(
        (adminList.body.data.items as { id: string }[]).some(
          (c) => c.id === car.id,
        ),
      ).toBe(true);
      const theirs = await request(server)
        .get('/cars/me')
        .set(stranger.auth)
        .expect(200);
      expect(
        (theirs.body.data.items as { id: string }[]).some(
          (c) => c.id === car.id,
        ),
      ).toBe(false);
    });

    it('POST /cars takes the owner from the JWT and rejects a body owner', async () => {
      const made = await request(server)
        .post('/cars')
        .set(stranger.auth)
        .send({
          brand: 'Toyota',
          model: 'Camry',
          licensePlate: 'ABD9001',
          vehicleCategory: 'sedan',
          fuelType: 'gasoline_95',
          lifeTimeKilometers: 1,
          tankCapacity: 60,
        })
        .expect(201);
      const mine = await request(server)
        .get('/cars/me')
        .set(stranger.auth)
        .expect(200);
      expect(
        (mine.body.data.items as { id: string }[]).some(
          (c) => c.id === made.body.data.id,
        ),
      ).toBe(true);
      await request(server)
        .post('/cars')
        .set(stranger.auth)
        .send({
          brand: 'Toyota',
          model: 'Camry',
          licensePlate: 'ABD9002',
          vehicleCategory: 'sedan',
          fuelType: 'gasoline_95',
          lifeTimeKilometers: 1,
          owner: owner.id,
          tankCapacity: 60,
        })
        .expect(400);
    });

    it('a car is readable by its owner; a stranger gets 404 (ids are not probeable)', async () => {
      const car = await newCar();
      await request(server).get(`/cars/${car.id}`).set(owner.auth).expect(200);
      const notFound = (r: request.Response) =>
        expect(r.body.error).toBe('FUEL_CAR_NOT_FOUND');
      await request(server)
        .get(`/cars/${car.id}`)
        .set(stranger.auth)
        .expect(404)
        .expect(notFound);
      await request(server)
        .put(`/cars/${car.id}`)
        .set(stranger.auth)
        .send({ model: 'Hack' })
        .expect(404)
        .expect(notFound);
      await request(server)
        .delete(`/cars/${car.id}`)
        .set(stranger.auth)
        .expect(404)
        .expect(notFound);
    });

    it('admin writes need x-admin-key', async () => {
      const car = await newCar();
      await request(server)
        .put(`/cars/admin/${car.id}`)
        .set(owner.auth)
        .send({ gpsId: 'g1' })
        .expect(401);
      await request(server)
        .put('/fuel-prices')
        .set(owner.auth)
        .send({ diesel: 1 })
        .expect(401);
      await request(server)
        .post('/stations')
        .set(owner.auth)
        .send({ name: 'x' })
        .expect(401);
    });
  });

  describe('owner pairs the tag (B-26)', () => {
    type CarBody = { data: { id: string; nfcId?: string } };
    type ErrorBody = { error: string };
    const carOf = (res: { body: unknown }) => (res.body as CarBody).data;
    const errorOf = (res: { body: unknown }) => (res.body as ErrorBody).error;
    const body = (
      licensePlate: string,
      over: Record<string, unknown> = {},
    ) => ({
      brand: 'Toyota',
      model: 'Camry',
      licensePlate,
      vehicleCategory: 'sedan',
      fuelType: 'gasoline_91',
      lifeTimeKilometers: 1,
      tankCapacity: 60,
      ...over,
    });

    it('the owner creates a car with a scanned tag, stored upper-case, and fuels with it', async () => {
      const res = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8001', { nfcId: ' 04b26a000001 ' }))
        .expect(201);
      expect(carOf(res).nfcId).toBe('04B26A000001');

      const started = await start(owner, '04B26A000001').expect(201);
      const id = carOf(started).id;
      await request(server)
        .post(`/payment-verification/${id}/cancel`)
        .set(owner.auth)
        .expect(200);
    }, 60_000);

    it('a tag on another car is 409 FUEL_DEVICE_TAKEN, on create and on update', async () => {
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8002', { nfcId: '04B26A000002' }))
        .expect(201);

      const onCreate = await request(server)
        .post('/cars')
        .set(stranger.auth)
        .send(body('BDE8003', { nfcId: '04b26a000002' }))
        .expect(409);
      expect(errorOf(onCreate)).toBe('FUEL_DEVICE_TAKEN');

      const other = await request(server)
        .post('/cars')
        .set(stranger.auth)
        .send(body('BDE8004'))
        .expect(201);
      const onUpdate = await request(server)
        .put(`/cars/${carOf(other).id}`)
        .set(stranger.auth)
        .send({ nfcId: '04B26A000002' })
        .expect(409);
      expect(errorOf(onUpdate)).toBe('FUEL_DEVICE_TAKEN');
    });

    it('the owner pairs a tag later with PUT and unpairs it with DELETE /cars/:id/tag', async () => {
      const created = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8005'))
        .expect(201);
      const id = carOf(created).id;
      expect(carOf(created).nfcId).toBeUndefined();

      const paired = await request(server)
        .put(`/cars/${id}`)
        .set(owner.auth)
        .send({ nfcId: '04B26A000005' })
        .expect(200);
      expect(carOf(paired).nfcId).toBe('04B26A000005');

      // Only the main owner can unpair; strangers get 404.
      await request(server)
        .delete(`/cars/${id}/tag`)
        .set(stranger.auth)
        .expect(404);

      const unpaired = await request(server)
        .delete(`/cars/${id}/tag`)
        .set(owner.auth)
        .expect(200);
      expect(carOf(unpaired).nfcId).toBeUndefined();
      await start(owner, '04B26A000005').expect(404);

      // The released tag can be paired with another car.
      await request(server)
        .post('/cars')
        .set(stranger.auth)
        .send(body('BDE8006', { nfcId: '04B26A000005' }))
        .expect(201);
    });

    it('deleting a car releases its tag', async () => {
      const created = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8007', { nfcId: '04B26A000007' }))
        .expect(201);
      await request(server)
        .delete(`/cars/${carOf(created).id}`)
        .set(owner.auth)
        .expect(200);
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8008', { nfcId: '04B26A000007' }))
        .expect(201);
    });

    it('rejects a tag outside the device id pattern with 400', async () => {
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body('BDE8009', { nfcId: '04 B2#' }))
        .expect(400);
    });
  });

  describe('plate, tank and delete (B-17, B-18)', () => {
    const body = (over: Record<string, unknown> = {}) => ({
      brand: 'Toyota',
      model: 'Camry',
      licensePlate: 'ABJ7001',
      vehicleCategory: 'sedan',
      fuelType: 'gasoline_95',
      lifeTimeKilometers: 1,
      tankCapacity: 60,
      ...over,
    });

    it('ownershipCategory defaults to private and is saved when given', async () => {
      const a = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7101' }))
        .expect(201);
      expect(a.body.data.ownershipCategory).toBe('private');
      const b = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7102', ownershipCategory: 'family' }))
        .expect(201);
      expect(b.body.data.ownershipCategory).toBe('family');
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7103', ownershipCategory: 'fleet' }))
        .expect(400);
    });

    it('a duplicate plate, also in Arabic, is 409 FUEL_PLATE_TAKEN', async () => {
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7201' }))
        .expect(201);
      const same = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'abj 7201' }))
        .expect(409);
      expect(same.body.error ?? same.body.message).toContain(
        'FUEL_PLATE_TAKEN',
      );
      // ا ب ح ٧٢٠١ prints as A B J 7201
      const arabic = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ابح٧٢٠١' }))
        .expect(409);
      expect(arabic.body.error ?? arabic.body.message).toContain(
        'FUEL_PLATE_TAKEN',
      );
    });

    it('a tank under 1 litre is 400', async () => {
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7301', tankCapacity: 0 }))
        .expect(400);
    });

    it('delete is refused during an open session, then soft-deletes', async () => {
      const car = await newCar();
      const session = (
        (await start(owner, car.tag).expect(201)).body.data as { id: string }
      ).id;
      const refused = await request(server)
        .delete(`/cars/${car.id}`)
        .set(owner.auth)
        .expect(409);
      expect(refused.body.error ?? refused.body.message).toContain(
        'FUEL_CAR_SESSION_ACTIVE',
      );

      await paymentModel.updateOne(
        { _id: session },
        { $set: { status: 'rejected' } },
      );
      const gone = await request(server)
        .delete(`/cars/${car.id}`)
        .set(owner.auth)
        .expect(200);
      expect(gone.body.data.isActive).toBe(false);

      const list = await request(server)
        .get('/cars/me')
        .set(owner.auth)
        .expect(200);
      expect(
        (list.body.data.items as { id: string }[]).some((c) => c.id === car.id),
      ).toBe(false);
      // A deleted car is gone for the user routes too.
      await request(server).get(`/cars/${car.id}`).set(owner.auth).expect(404);
    });

    it('a deleted car frees its plate', async () => {
      const made = await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7401' }))
        .expect(201);
      await request(server)
        .delete(`/cars/${made.body.data.id}`)
        .set(owner.auth)
        .expect(200);
      await request(server)
        .post('/cars')
        .set(owner.auth)
        .send(body({ licensePlate: 'ABJ7401' }))
        .expect(201);
    });
  });

  describe('drivers (B-05 – B-08)', () => {
    const invite = (carId: string, who: TestUser = driver, by = owner) =>
      request(server)
        .post('/driver-invitations')
        .set(by.auth)
        .send({ driver: who.id, car: carId });

    it('invite → accept → driving → start ok → remove → start 403', async () => {
      const car = await newCar();
      const inv = await invite(car.id).expect(201);
      const invId = inv.body.data.id as string;

      // B-06: the lists are populated and filtered by the JWT user.
      const received = await request(server)
        .get('/driver-invitations/received')
        .set(driver.auth)
        .expect(200);
      const row = (
        received.body.data as { id: string; owner: { name: string } }[]
      ).find((r) => r.id === invId);
      expect(row?.owner.name).toBeTruthy();
      const sent = await request(server)
        .get('/driver-invitations/sent')
        .set(owner.auth)
        .expect(200);
      expect(
        (sent.body.data as { id: string }[]).some((r) => r.id === invId),
      ).toBe(true);

      // Only the invited driver answers; anyone else gets 404.
      await request(server)
        .put(`/driver-invitations/${invId}/accept`)
        .set(stranger.auth)
        .expect(404);
      await request(server)
        .put(`/driver-invitations/${invId}/accept`)
        .set(driver.auth)
        .expect(200);

      // B-05
      const driving = await request(server)
        .get('/cars/driving')
        .set(driver.auth)
        .expect(200);
      const mine = (
        driving.body.data as {
          id: string;
          owner: { id: string };
          nfcId?: string;
          gpsId?: string;
        }[]
      ).find((c) => c.id === car.id);
      expect(mine?.owner.id).toBe(owner.id);
      // G-38: a driver never gets the tag id or the tracker id.
      expect(mine).not.toHaveProperty('nfcId');
      expect(mine).not.toHaveProperty('gpsId');

      const ok = await start(driver, car.tag).expect(201);
      await request(server)
        .post(`/payment-verification/${ok.body.data.id}/cancel`)
        .set(driver.auth);

      // B-07: only the owner removes; the driver gets 403, a stranger 404.
      await request(server)
        .delete(`/cars/${car.id}/drivers/${driver.id}`)
        .set(driver.auth)
        .expect(403)
        .expect((r) => expect(r.body.error).toBe('FUEL_NOT_CAR_OWNER'));
      await request(server)
        .delete(`/cars/${car.id}/drivers/${driver.id}`)
        .set(stranger.auth)
        .expect(404);
      await request(server)
        .delete(`/cars/${car.id}/drivers/${driver.id}`)
        .set(owner.auth)
        .expect(200);
      await request(server)
        .delete(`/cars/${car.id}/drivers/${driver.id}`)
        .set(owner.auth)
        .expect(404);

      const after = await start(driver, car.tag).expect(403);
      expect(after.body.error ?? after.body.message).toContain(
        'FUEL_NOT_CAR_DRIVER',
      );
      const drivingAfter = await request(server)
        .get('/cars/driving')
        .set(driver.auth)
        .expect(200);
      expect(
        (drivingAfter.body.data as { id: string }[]).some(
          (c) => c.id === car.id,
        ),
      ).toBe(false);
    });

    it('reject → re-invite, and a second open invite is 409', async () => {
      const car = await newCar();
      const first = await invite(car.id).expect(201);
      const dup = await invite(car.id).expect(409);
      expect(dup.body.error ?? dup.body.message).toContain(
        'FUEL_INVITE_EXISTS',
      );

      await request(server)
        .put(`/driver-invitations/${first.body.data.id}/reject`)
        .set(driver.auth)
        .expect(200);
      await invite(car.id).expect(201);
    });

    it('only the owner of the car can invite', async () => {
      const car = await newCar();
      await request(server)
        .post('/driver-invitations')
        .set(stranger.auth)
        .send({ driver: driver.id, car: car.id })
        .expect(403)
        .expect((r) => expect(r.body.error).toBe('FUEL_NOT_CAR_OWNER'));
    });
  });

  describe('owner reads a driver session (B-16)', () => {
    it('populated detail, images and the session are readable by the owner only', async () => {
      const car = await newCar();
      const inv = await request(server)
        .post('/driver-invitations')
        .set(owner.auth)
        .send({ driver: driver.id, car: car.id })
        .expect(201);
      await request(server)
        .put(`/driver-invitations/${inv.body.data.id}/accept`)
        .set(driver.auth)
        .expect(200);

      const started = await start(driver, car.tag).expect(201);
      const id = (started.body.data as { id: string }).id;
      await runToAfter(driver, id);
      const done = await request(server)
        .post(`/payment-verification/${id}/complete`)
        .set(driver.auth)
        .expect(200);
      const txId = done.body.data.fuelTransaction.id as string;

      const detail = await request(server)
        .get(`/ciro-fuel-transactions/${txId}`)
        .set(owner.auth)
        .expect(200);
      expect(detail.body.data).toMatchObject({
        id: txId,
        car: { id: car.id, brand: 'Toyota', licensePlate: expect.any(String) },
        driver: { id: driver.id },
        station: { name: 'Ciro Station', address: 'Olaya' },
        unitPrice: 2.33,
        readings: {
          before: { odometerKm: 152340, distanceToEmptyKm: 80 },
          after: { odometerKm: 152342, distanceToEmptyKm: 610 },
        },
        evidence: { dashboardBefore: true, pump: true, dashboardAfter: true },
        // The history sorts and totals by this date.
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
      expect(JSON.stringify(detail.body)).not.toContain('ocrRaw');

      // The owner's history and the driver's driven list, paginated.
      const mine = await request(server)
        .get('/ciro-fuel-transactions/me')
        .set(owner.auth)
        .expect(200);
      expect(mine.body.data).toHaveProperty('nextCursor');
      expect(
        (mine.body.data.items as { id: string }[]).some((x) => x.id === txId),
      ).toBe(true);
      const driven = await request(server)
        .get('/ciro-fuel-transactions/me/driven')
        .set(driver.auth)
        .expect(200);
      expect(
        (driven.body.data.items as { id: string }[]).some((x) => x.id === txId),
      ).toBe(true);
      await request(server)
        .get(`/ciro-fuel-transactions/${txId}`)
        .set(stranger.auth)
        .expect(404);

      // The owner reads the session and its three images (JPEG).
      await request(server)
        .get(`/payment-verification/${id}`)
        .set(owner.auth)
        .expect(200);
      for (const kind of ['dashboard-before', 'pump', 'dashboard-after']) {
        const img = await request(server)
          .get(`/payment-verification/${id}/images/${kind}`)
          .set(owner.auth)
          .expect(200);
        expect(img.headers['content-type']).toContain('image/jpeg');
      }

      // A stranger gets 404 for the session and its images.
      await request(server)
        .get(`/payment-verification/${id}`)
        .set(stranger.auth)
        .expect(404);
      await request(server)
        .get(`/payment-verification/${id}/images/pump`)
        .set(stranger.auth)
        .expect(404);
      // The owner still cannot write to the driver's session.
      await request(server)
        .post(`/payment-verification/${id}/complete`)
        .set(owner.auth)
        .expect(404);
    }, 60_000);
  });
});
