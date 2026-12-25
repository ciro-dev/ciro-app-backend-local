import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { PaymentStatus } from './enums/payment-status.enum';
import { PaymentsAdminController } from './payments-admin.controller';
import { PaymentsAdminService } from './payments-admin.service';

const adminKey = 'test-admin-key';
const paymentId = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';
const payment = {
  _id: paymentId,
  orderId: '90f492bb-e1b1-4689-b011-27dc0d196b15',
  user: '507f1f77bcf86cd799439011',
  purpose: 'wallet_top_up',
  provider: 'edfapay',
  amountHalalas: 1250,
  status: PaymentStatus.NEEDS_REVIEW,
  reviewReason: 'paid_after_failure',
  providerStatus: 'SETTLED',
  providerTransactionId: '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
  payerEmail: 'user@example.test',
  gatewayIdHints: ['79c4f34b-781a-4a47-9c52-62ba4c99c8dc'],
  refunds: [],
};

/** What AdminKeyGuard needs of Redis: no wrong keys so far. */
const countsWrongKeys = {
  get: () => Promise.resolve(null),
  multi: () => ({
    set: () => ({
      incrby: () => ({
        exec: () =>
          Promise.resolve([
            [null, 'OK'],
            [null, 1],
          ]),
      }),
    }),
  }),
};

describe('PaymentsAdminController', () => {
  let app: INestApplication<App>;
  let admin: { list: jest.Mock; recordRefund: jest.Mock; complete: jest.Mock };

  beforeAll(async () => {
    admin = { list: jest.fn(), recordRefund: jest.fn(), complete: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentsAdminController],
      providers: [
        { provide: PaymentsAdminService, useValue: admin },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'ADMIN_API_KEY' ? adminKey : undefined,
          },
        },
        { provide: 'REDIS_CLIENT', useValue: countsWrongKeys },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    // As in main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    admin.list.mockReset().mockResolvedValue([payment]);
    admin.recordRefund.mockReset().mockResolvedValue(payment);
    admin.complete.mockReset().mockResolvedValue(payment);
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => request(app.getHttpServer());

  it.each([
    ['GET', '/admin/payments'],
    ['POST', `/admin/payments/${paymentId}/refunds`],
    ['POST', `/admin/payments/${paymentId}/complete`],
  ])('refuses %s %s without the admin key', async (method, path) => {
    const call =
      method === 'GET' ? server().get(path) : server().post(path).send({});

    await call.expect(401);
    await (method === 'GET' ? server().get(path) : server().post(path))
      .set('x-admin-key', 'wrong-key')
      .expect(401);
    expect(admin.list).not.toHaveBeenCalled();
    expect(admin.recordRefund).not.toHaveBeenCalled();
    expect(admin.complete).not.toHaveBeenCalled();
  });

  describe('GET /admin/payments', () => {
    it('lists 50 payments by default, without the payer’s email', async () => {
      const { body } = await server()
        .get('/admin/payments')
        .set('x-admin-key', adminKey)
        .expect(200);

      expect(admin.list).toHaveBeenCalledWith(undefined, 50);
      expect(body).toEqual({
        items: [
          expect.objectContaining({
            id: paymentId,
            userId: payment.user,
            status: 'needs_review',
            reviewReason: 'paid_after_failure',
            providerTransactionId: payment.providerTransactionId,
            creditAttempts: 0,
            refunds: [],
          }),
        ],
      });
      expect(JSON.stringify(body)).not.toContain('user@example.test');
      expect((body as { items: object[] }).items[0]).not.toHaveProperty(
        'gatewayIdHints',
      );
    });

    it('filters by status and limit', async () => {
      await server()
        .get('/admin/payments?status=needs_review&limit=10')
        .set('x-admin-key', adminKey)
        .expect(200);

      expect(admin.list).toHaveBeenCalledWith('needs_review', 10);
    });

    it.each(['status=lost', 'limit=0', 'limit=201', 'limit=ten', 'page=2'])(
      'answers 400 for %s',
      async (query) => {
        await server()
          .get(`/admin/payments?${query}`)
          .set('x-admin-key', adminKey)
          .expect(400);
        expect(admin.list).not.toHaveBeenCalled();
      },
    );
  });

  describe('POST /admin/payments/:id/refunds', () => {
    const refund = {
      amountHalalas: 1250,
      providerReference: 'refund-ref-1',
      reason: 'The customer asked',
    };

    it('records a refund made in the provider’s dashboard', async () => {
      await server()
        .post(`/admin/payments/${paymentId}/refunds`)
        .set('x-admin-key', adminKey)
        .send(refund)
        .expect(200);

      expect(admin.recordRefund).toHaveBeenCalledWith(paymentId, refund);
    });

    it.each([
      ['no amount', { ...refund, amountHalalas: undefined }],
      ['a zero amount', { ...refund, amountHalalas: 0 }],
      ['a fractional amount', { ...refund, amountHalalas: 12.5 }],
      ['no reference', { ...refund, providerReference: '' }],
      ['a long reference', { ...refund, providerReference: 'r'.repeat(129) }],
      ['no reason', { ...refund, reason: undefined }],
      ['an unknown field', { ...refund, status: 'refunded' }],
    ])('answers 400 for %s', async (_label, body) => {
      await server()
        .post(`/admin/payments/${paymentId}/refunds`)
        .set('x-admin-key', adminKey)
        .send(body)
        .expect(400);

      expect(admin.recordRefund).not.toHaveBeenCalled();
    });
  });

  describe('POST /admin/payments/:id/complete', () => {
    it('completes a payment after checking the provider', async () => {
      await server()
        .post(`/admin/payments/${paymentId}/complete`)
        .set('x-admin-key', adminKey)
        .send({ note: 'Paid in the EdfaPay dashboard' })
        .expect(200);

      expect(admin.complete).toHaveBeenCalledWith(
        paymentId,
        'Paid in the EdfaPay dashboard',
      );
    });

    it.each([{}, { note: '' }, { note: 'n'.repeat(501) }])(
      'answers 400 for %o',
      async (body) => {
        await server()
          .post(`/admin/payments/${paymentId}/complete`)
          .set('x-admin-key', adminKey)
          .send(body)
          .expect(400);

        expect(admin.complete).not.toHaveBeenCalled();
      },
    );
  });
});
