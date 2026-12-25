import {
  ExecutionContext,
  INestApplication,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AppleTransactionsService } from './apple/apple-transactions.service';
import { PaymentStatus } from './enums/payment-status.enum';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

const USER = '507f1f77bcf86cd799439011';
const PAYMENT_ID = 'fbb62bdd-290f-41d4-8aae-01f7f5a00c3c';

describe('PaymentsController', () => {
  let app: INestApplication<App>;
  let payments: { findForUser: jest.Mock };
  let apple: { submit: jest.Mock };

  beforeAll(async () => {
    payments = { findForUser: jest.fn() };
    apple = { submit: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentsController],
      providers: [
        { provide: PaymentsService, useValue: payments },
        { provide: AppleTransactionsService, useValue: apple },
      ],
    })
      // The guard has its own tests: here it signs in USER.
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<{ user: object }>().user = {
            userId: USER,
          };
          return true;
        },
      })
      .compile();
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
    payments.findForUser.mockReset();
    apple.submit.mockReset();
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  describe('GET /payments/:id', () => {
    it.each([
      [PaymentStatus.PENDING, 'pending'],
      [PaymentStatus.NEEDS_REVIEW, 'pending'],
      [PaymentStatus.COMPLETED, 'completed'],
      [PaymentStatus.REFUNDED, 'failed'],
    ])('shows the payer a %s payment as %s', async (status, shown) => {
      payments.findForUser.mockResolvedValue({
        _id: PAYMENT_ID,
        purpose: 'translation_minutes',
        status,
        payerEmail: 'secret@example.test',
        amountHalalas: 1500,
      });

      await http().get(`/payments/${PAYMENT_ID}`).expect(200, {
        paymentId: PAYMENT_ID,
        purpose: 'translation_minutes',
        status: shown,
      });
      expect(payments.findForUser).toHaveBeenCalledWith(PAYMENT_ID, USER);
    });

    it("answers 404 for another user's payment", async () => {
      payments.findForUser.mockRejectedValue(
        new NotFoundException('Payment order not found'),
      );

      await http().get(`/payments/${PAYMENT_ID}`).expect(404);
    });

    it('refuses an ID that is not a UUID, without a query', async () => {
      await http().get('/payments/abc').expect(400);
      expect(payments.findForUser).not.toHaveBeenCalled();
    });
  });

  describe('POST /payments/apple/transactions', () => {
    const post = (body: object) =>
      http().post('/payments/apple/transactions').send(body);

    it('passes the signed transaction and the payment, and answers 200', async () => {
      apple.submit.mockResolvedValue({
        paymentId: PAYMENT_ID,
        status: 'completed',
        remainingSeconds: 3700,
      });

      await post({ signedTransaction: 'a.b.c', paymentId: PAYMENT_ID }).expect(
        200,
        { paymentId: PAYMENT_ID, status: 'completed', remainingSeconds: 3700 },
      );
      expect(apple.submit).toHaveBeenCalledWith(USER, 'a.b.c', PAYMENT_ID);
    });

    it('accepts a transaction with no payment', async () => {
      apple.submit.mockResolvedValue({ paymentId: PAYMENT_ID });

      await post({ signedTransaction: 'a.b.c' }).expect(200);
      expect(apple.submit).toHaveBeenCalledWith(USER, 'a.b.c', undefined);
    });

    it.each([
      ['no transaction', {}],
      ['an empty transaction', { signedTransaction: '' }],
      [
        'a payment that is not a UUID',
        { signedTransaction: 'a.b.c', paymentId: 'p1' },
      ],
      ['a user', { signedTransaction: 'a.b.c', userId: USER }],
      [
        'a transaction too long to be one',
        { signedTransaction: 'a'.repeat(32_769) },
      ],
    ])('refuses %s', async (_why, body) => {
      await post(body).expect(400);
      expect(apple.submit).not.toHaveBeenCalled();
    });
  });
});
