import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request, { type Response } from 'supertest';
import type { App } from 'supertest/types';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { GlobalResponseInterceptor } from '../src/common/interceptors/global-response.interceptor';
import { JwtStrategy } from '../src/modules/auth/strategies/jwt.strategy';
import { UNITS_NEVER_CHANGE } from '../src/modules/subscriptions/admin/products-admin.dto';
import { ServiceProductsAdminModule } from '../src/modules/subscriptions/admin/products-admin.module';
import {
  PRODUCT_HISTORY_IMMUTABLE_MESSAGE,
  ServiceProductHistory,
  ServiceProductHistoryDocument,
} from '../src/modules/subscriptions/schemas/service-product-history.schema';
import {
  ServiceProduct,
  ServiceProductDocument,
} from '../src/modules/subscriptions/schemas/service-product.schema';
import type {
  ServiceProductChangeView,
  ServiceProductView,
} from '../src/modules/subscriptions/service-products.service';
import {
  APPLE_PRODUCT_NEVER_CHANGES,
  ServiceProductsService,
} from '../src/modules/subscriptions/service-products.service';
import {
  DEFAULT_SUBSCRIPTION_SERVICES,
  SUBSCRIPTION_SERVICES,
  TRANSLATION_SERVICE,
} from '../src/modules/subscriptions/subscription-services';
import type { ProductSnapshot } from '../src/modules/subscriptions/subscription.types';
import { User, UserDocument } from '../src/modules/users/schemas/user.schema';
import { setUserRole } from '../src/scripts/user-role';
import {
  startReplSet,
  TEST_ADMIN_KEY,
  TEST_JWT_SECRET,
} from './helpers/replset';
import { createUser, TestUser } from './helpers/users';

/** A second service, known only to this test's catalogue. */
const POINTS = 'e2e_points';

/** Any provider but `none`: the role is refused while every code is 123456. */
const SMS_PROVIDER = 'taqnyat';

type ProductBody = Omit<ServiceProductView, 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt: string;
};
type ChangeBody = Omit<ServiceProductChangeView, 'changedAt'> & {
  changedAt: string;
};

const NEW_PACK = {
  service: TRANSLATION_SERVICE,
  name: '60 minutes',
  type: 'pack',
  units: 3_600,
  priceHalalas: 1_900,
};

const dataOf = <T>(response: Response): T =>
  (response.body as { data: T }).data;
const messageOf = (response: Response): unknown =>
  (response.body as { message: unknown }).message;

/**
 * Payment task 6 on a real replica set: a super admin changes packages and
 * prices without a deploy, everyone else is refused, and every change is
 * kept. No Redis is needed, and `.env` is not read.
 */
describe('Service products admin routes (e2e)', () => {
  let replSet: MongoMemoryReplSet;
  let moduleRef: TestingModule;
  let app: INestApplication<App>;
  let users: Model<UserDocument>;
  let products: Model<ServiceProductDocument>;
  let changes: Model<ServiceProductHistoryDocument>;
  let selling: ServiceProductsService;
  let admin: TestUser;
  let user: TestUser;
  const envBefore: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // ConfigService reads process.env first: pin what the guards read.
    for (const [key, value] of Object.entries({
      JWT_SECRET: TEST_JWT_SECRET,
      SMS_PROVIDER,
    })) {
      envBefore[key] = process.env[key];
      process.env[key] = value;
    }
    replSet = await startReplSet();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(replSet.getUri()),
        PassportModule,
        ServiceProductsAdminModule,
      ],
      providers: [JwtStrategy],
    })
      .overrideProvider(SUBSCRIPTION_SERVICES)
      .useValue({
        ...DEFAULT_SUBSCRIPTION_SERVICES,
        [POINTS]: { unit: 'point' },
      })
      .compile();

    app = moduleRef.createNestApplication<INestApplication<App>>();
    // The same pipe, interceptor and filter as `src/main.ts`.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalInterceptors(new GlobalResponseInterceptor());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    await app.listen(0);

    users = app.get(getModelToken(User.name));
    products = app.get(getModelToken(ServiceProduct.name));
    changes = app.get(getModelToken(ServiceProductHistory.name));
    selling = app.get(ServiceProductsService);
    // The unique indexes must exist before the checks that rely on them.
    await Promise.all([products.init(), changes.init()]);

    admin = await createUser(app, 'Admin');
    user = await createUser(app, 'User');
    await setUserRole(users, SMS_PROVIDER, 'grant', admin.phoneNumber);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const http = () => request(app.getHttpServer());

  async function addProduct(overrides: object = {}): Promise<ProductBody> {
    const response = await http()
      .post('/admin/products')
      .set(admin.auth)
      .send({ ...NEW_PACK, ...overrides })
      .expect(201);
    return dataOf<ProductBody>(response);
  }

  async function list(service = TRANSLATION_SERVICE): Promise<ProductBody[]> {
    const response = await http()
      .get('/admin/products')
      .query({ service })
      .set(admin.auth)
      .expect(200);
    return dataOf<{ items: ProductBody[] }>(response).items;
  }

  async function historyOf(id: string, limit?: number): Promise<ChangeBody[]> {
    const response = await http()
      .get(`/admin/products/${id}/history`)
      .query(limit === undefined ? {} : { limit })
      .set(admin.auth)
      .expect(200);
    return dataOf<{ items: ChangeBody[] }>(response).items;
  }

  const patch = (id: string, body: object) =>
    http().patch(`/admin/products/${id}`).set(admin.auth).send(body);

  const snapshot = (overrides: Partial<ProductSnapshot> = {}) => ({
    name: NEW_PACK.name,
    type: NEW_PACK.type,
    units: NEW_PACK.units,
    priceHalalas: NEW_PACK.priceHalalas,
    appleProductId: null,
    active: true,
    sortOrder: 0,
    ...overrides,
  });

  const SOME_ID = new Types.ObjectId().toHexString();
  const ROUTES = [
    ['get', '/admin/products?service=translation'],
    ['post', '/admin/products'],
    ['patch', `/admin/products/${SOME_ID}`],
    ['get', `/admin/products/${SOME_ID}/history`],
  ] as const;

  it.each(ROUTES)(
    '%s %s refuses no token, the shared admin key and a normal user',
    async (method, path) => {
      await http()[method](path).expect(401);
      await http()[method](path).set('x-admin-key', TEST_ADMIN_KEY).expect(401);
      await http()[method](path).set(user.auth).expect(403);
      await http()
        [method](path)
        .set(user.auth)
        .set('x-admin-key', TEST_ADMIN_KEY)
        .expect(403);
    },
  );

  it('adds a package at version 1, and a monthly plan', async () => {
    const pack = await addProduct();

    expect(pack).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{24}$/) as string,
      service: TRANSLATION_SERVICE,
      ...snapshot(),
      version: 1,
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
    });
    expect(
      await addProduct({ name: 'Monthly', type: 'monthly' }),
    ).toMatchObject({ type: 'monthly', version: 1 });
  });

  it.each([0, -1, 1.5])(
    'refuses %p minutes or halalas, and saves nothing',
    async (value) => {
      const before = await products.countDocuments();

      for (const field of ['units', 'priceHalalas']) {
        await http()
          .post('/admin/products')
          .set(admin.auth)
          .send({ ...NEW_PACK, [field]: value })
          .expect(400);
      }
      expect(await products.countDocuments()).toBe(before);
    },
  );

  it('needs a service the catalogue has', async () => {
    const response = await http()
      .post('/admin/products')
      .set(admin.auth)
      .send({ ...NEW_PACK, service: 'karaoke' })
      .expect(400);
    expect(messageOf(response)).toContain('There is no service "karaoke"');

    await http().get('/admin/products').set(admin.auth).expect(400);
    await http()
      .get('/admin/products?service=karaoke')
      .set(admin.auth)
      .expect(400);
  });

  it("changes a price at once, as in the plan's example", async () => {
    const pack = await addProduct({ name: 'New price' });

    const response = await patch(pack.id, {
      priceHalalas: 2_900,
      version: 1,
    }).expect(200);

    expect(dataOf<ProductBody>(response)).toMatchObject({
      id: pack.id,
      priceHalalas: 2_900,
      units: NEW_PACK.units,
      version: 2,
    });
    expect((await list()).find((p) => p.id === pack.id)).toMatchObject({
      priceHalalas: 2_900,
      version: 2,
    });
    // What the app's package list reads (Task 10): no cache, no deploy.
    expect(
      (await selling.listActive(TRANSLATION_SERVICE)).find(
        (p) => p.id === pack.id,
      ),
    ).toMatchObject({ priceHalalas: 2_900 });
  });

  it('refuses an old version, a change of units, and a change without a version', async () => {
    const pack = await addProduct({ name: 'Old version' });
    await patch(pack.id, { priceHalalas: 2_900, version: 1 }).expect(200);

    const stale = await patch(pack.id, {
      priceHalalas: 3_900,
      version: 1,
    }).expect(409);
    expect(messageOf(stale)).toContain('the version is now 2');

    const units = await patch(pack.id, { units: 7_200, version: 2 }).expect(
      400,
    );
    expect(messageOf(units)).toEqual([UNITS_NEVER_CHANGE]);

    await patch(pack.id, { priceHalalas: 3_900 }).expect(400);
    await patch(pack.id, { type: 'monthly', version: 2 }).expect(400);
    await patch(pack.id, { version: 2 }).expect(400);

    expect((await list()).find((p) => p.id === pack.id)).toMatchObject({
      priceHalalas: 2_900,
      units: NEW_PACK.units,
      type: 'pack',
      version: 2,
    });
  });

  it('lets one of two changes made at once through', async () => {
    const pack = await addProduct({ name: 'Race' });

    const responses = await Promise.all([
      patch(pack.id, { priceHalalas: 2_900, version: 1 }),
      patch(pack.id, { priceHalalas: 3_900, version: 1 }),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await historyOf(pack.id)).map((c) => c.version)).toEqual([2, 1]);
  });

  it('writes nothing for a change that sets nothing new', async () => {
    const pack = await addProduct({ name: 'Same' });

    const response = await patch(pack.id, {
      name: ' Same ',
      priceHalalas: NEW_PACK.priceHalalas,
      version: 1,
    }).expect(200);

    expect(dataOf<ProductBody>(response).version).toBe(1);
    expect(await historyOf(pack.id)).toHaveLength(1);
  });

  it('keeps a package turned off in the list, and stops selling it', async () => {
    const pack = await addProduct({ name: 'Turned off' });

    await patch(pack.id, { active: false, version: 1 }).expect(200);

    expect((await list()).find((p) => p.id === pack.id)).toMatchObject({
      active: false,
      version: 2,
    });
    expect(
      (await selling.listActive(TRANSLATION_SERVICE)).map((p) => p.id),
    ).not.toContain(pack.id);
    // A payment started before still finds what it paid for.
    await expect(
      selling.findForService(pack.id, TRANSLATION_SERVICE),
    ).resolves.toMatchObject({ active: false, units: NEW_PACK.units });
    await expect(selling.findForService(pack.id, POINTS)).resolves.toBeNull();
  });

  it('keeps who changed what, newest first', async () => {
    const pack = await addProduct({ name: 'History' });
    await patch(pack.id, { priceHalalas: 2_900, version: 1 }).expect(200);
    await patch(pack.id, { active: false, version: 2 }).expect(200);

    const named = { name: 'History' };
    expect(await historyOf(pack.id)).toEqual([
      {
        version: 3,
        changedBy: admin.id,
        changedAt: expect.any(String) as string,
        before: snapshot({ ...named, priceHalalas: 2_900 }),
        after: snapshot({ ...named, priceHalalas: 2_900, active: false }),
      },
      {
        version: 2,
        changedBy: admin.id,
        changedAt: expect.any(String) as string,
        before: snapshot(named),
        after: snapshot({ ...named, priceHalalas: 2_900 }),
      },
      {
        version: 1,
        changedBy: admin.id,
        changedAt: expect.any(String) as string,
        before: null,
        after: snapshot(named),
      },
    ]);
    expect((await historyOf(pack.id, 1)).map((c) => c.version)).toEqual([3]);
  });

  it('never rewrites or deletes history', async () => {
    await addProduct({ name: 'Immutable' });

    await expect(
      changes.updateOne({}, { $set: { version: 99 } }).exec(),
    ).rejects.toThrow(PRODUCT_HISTORY_IMMUTABLE_MESSAGE);
    await expect(changes.deleteMany({}).exec()).rejects.toThrow(
      PRODUCT_HISTORY_IMMUTABLE_MESSAGE,
    );
  });

  it('answers 409 when another package sells the same Apple product', async () => {
    await addProduct({ name: 'Apple', appleProductId: 'e2e.minutes.60' });

    const response = await http()
      .post('/admin/products')
      .set(admin.auth)
      .send({ ...NEW_PACK, name: 'Apple 2', appleProductId: 'e2e.minutes.60' })
      .expect(409);

    expect(messageOf(response)).toContain('e2e.minutes.60');
  });

  it('sets the Apple product of a package once, and refuses one another package sells', async () => {
    const pack = await addProduct({ name: 'Apple later' });
    await addProduct({ name: 'Apple taken', appleProductId: 'e2e.taken' });

    const response = await patch(pack.id, {
      appleProductId: 'e2e.minutes.later',
      version: 1,
    }).expect(200);
    expect(dataOf<ProductBody>(response)).toMatchObject({
      appleProductId: 'e2e.minutes.later',
      version: 2,
    });
    expect(
      (
        await selling.findByAppleProductId(
          'e2e.minutes.later',
          TRANSLATION_SERVICE,
        )
      )?.id,
    ).toBe(pack.id);
    const [change] = await changes
      .find({ productId: new Types.ObjectId(pack.id) })
      .sort({ version: -1 })
      .lean();
    expect(change).toMatchObject({
      version: 2,
      before: { appleProductId: null },
      after: { appleProductId: 'e2e.minutes.later' },
    });

    // The same value again changes nothing; another one is refused.
    await patch(pack.id, {
      appleProductId: 'e2e.minutes.later',
      version: 2,
    }).expect(200);
    const moved = await patch(pack.id, {
      appleProductId: 'e2e.minutes.other',
      version: 2,
    }).expect(400);
    expect(messageOf(moved)).toBe(APPLE_PRODUCT_NEVER_CHANGES);

    const other = await addProduct({ name: 'Apple duplicate' });
    const taken = await patch(other.id, {
      appleProductId: 'e2e.taken',
      version: 1,
    }).expect(409);
    expect(messageOf(taken)).toContain('e2e.taken');
    await patch(other.id, { appleProductId: '', version: 1 }).expect(400);
    expect((await list()).find((p) => p.id === other.id)).toMatchObject({
      appleProductId: null,
      version: 1,
    });
  });

  it('lists a service in sortOrder, then oldest first, apart from the others', async () => {
    const last = await addProduct({ service: POINTS, name: 'C', sortOrder: 2 });
    const first = await addProduct({
      service: POINTS,
      name: 'A',
      sortOrder: 1,
    });
    const second = await addProduct({
      service: POINTS,
      name: 'B',
      sortOrder: 1,
    });

    expect((await list(POINTS)).map((p) => p.id)).toEqual([
      first.id,
      second.id,
      last.id,
    ]);
    expect((await list()).map((p) => p.service)).not.toContain(POINTS);
  });

  it('answers 404 for a package that does not exist, and 400 for an ID that is not one', async () => {
    const missing = new Types.ObjectId().toHexString();

    await patch(missing, { priceHalalas: 2_900, version: 1 }).expect(404);
    await http()
      .get(`/admin/products/${missing}/history`)
      .set(admin.auth)
      .expect(404);
    await patch('not-an-id', { priceHalalas: 2_900, version: 1 }).expect(400);
    await http()
      .get('/admin/products/not-an-id/history')
      .set(admin.auth)
      .expect(400);
  });

  it('refuses an admin the moment the role is removed', async () => {
    const other = await createUser(app, 'Other admin');
    await setUserRole(users, SMS_PROVIDER, 'grant', other.phoneNumber);
    await http()
      .get('/admin/products?service=translation')
      .set(other.auth)
      .expect(200);

    await setUserRole(users, SMS_PROVIDER, 'remove', other.phoneNumber);

    await http()
      .get('/admin/products?service=translation')
      .set(other.auth)
      .expect(403);
  });
});
