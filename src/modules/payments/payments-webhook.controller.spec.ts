import {
  BadRequestException,
  INestApplication,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { CiroFuelPaymentController } from '../ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.controller';
import { AppleTransactionsService } from './apple/apple-transactions.service';
import { PaymentsService } from './payments.service';
import { PaymentsWebhookController } from './payments-webhook.controller';

// The body parsers and the validation pipe of main.ts.
function appOf(moduleRef: {
  createNestApplication: (options: {
    rawBody: boolean;
  }) => INestApplication<App>;
}): INestApplication<App> {
  const app = moduleRef.createNestApplication({ rawBody: true });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  return app;
}

const fields = {
  order_id: '90f492bb-e1b1-4689-b011-27dc0d196b15',
  trans_id: '79c4f34b-781a-4a47-9c52-62ba4c99c8dc',
  result: 'SUCCESS',
  status: 'SETTLED',
  hash: '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
};

// EdfaPay posts callbacks as form data. Both paths run the same code.
describe.each(['/payments/webhook/edfapay', '/ciro-fuel-payment/webhook'])(
  'EdfaPay callback at %s',
  (path) => {
    let app: INestApplication<App>;
    let payments: { handleEdfaPayCallback: jest.Mock };

    beforeAll(async () => {
      payments = { handleEdfaPayCallback: jest.fn() };
      const moduleRef = await Test.createTestingModule({
        controllers: [PaymentsWebhookController, CiroFuelPaymentController],
        providers: [
          { provide: PaymentsService, useValue: payments },
          {
            provide: AppleTransactionsService,
            useValue: { notify: jest.fn() },
          },
        ],
      }).compile();
      app = appOf(moduleRef);
      await app.listen(0, '127.0.0.1');
    });

    beforeEach(() => {
      payments.handleEdfaPayCallback
        .mockReset()
        .mockResolvedValue({ status: 'processed' });
    });

    afterAll(async () => {
      await app.close();
    });

    const post = () => request(app.getHttpServer()).post(path);

    it('reads a urlencoded form', async () => {
      await post()
        .type('form')
        .send(fields)
        .expect(200, { status: 'processed' });

      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith(fields);
    });

    it('reads a multipart form', async () => {
      let req = post();
      for (const [name, value] of Object.entries(fields)) {
        req = req.field(name, value);
      }
      await req.expect(200, { status: 'processed' });

      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith(fields);
    });

    it('reads JSON', async () => {
      await post().send(fields).expect(200);

      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith(fields);
    });

    it('passes an empty object for a callback without a body', async () => {
      await post().expect(200);

      expect(payments.handleEdfaPayCallback).toHaveBeenCalledWith({});
    });

    it('refuses a file', async () => {
      await post()
        .field('order_id', fields.order_id)
        .attach('file', Buffer.from('not a callback'), 'file.txt')
        .expect(400);

      expect(payments.handleEdfaPayCallback).not.toHaveBeenCalled();
    });

    it('refuses more fields than a callback has', async () => {
      let req = post();
      for (let i = 0; i < 70; i++) req = req.field(`field_${i}`, 'x');
      await req.expect(400);

      expect(payments.handleEdfaPayCallback).not.toHaveBeenCalled();
    });
  },
);

describe('Apple notification at /payments/webhook/apple', () => {
  let app: INestApplication<App>;
  let apple: { notify: jest.Mock };

  beforeAll(async () => {
    apple = { notify: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentsWebhookController],
      providers: [
        { provide: PaymentsService, useValue: {} },
        { provide: AppleTransactionsService, useValue: apple },
      ],
    }).compile();
    app = appOf(moduleRef);
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    apple.notify.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (body: object) =>
    request(app.getHttpServer()).post('/payments/webhook/apple').send(body);

  it('passes the signed payload on, and answers 200 so Apple stops sending it', async () => {
    await post({ signedPayload: 'a.b.c' }).expect(200, {
      status: 'received',
    });

    expect(apple.notify).toHaveBeenCalledWith('a.b.c');
  });

  it.each([
    ['no payload', {}],
    ['an empty payload', { signedPayload: '' }],
    ['a field Apple never sends', { signedPayload: 'a.b.c', extra: 1 }],
  ])('refuses %s', async (_, body) => {
    await post(body).expect(400);

    expect(apple.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['a refused signature', new BadRequestException('refused'), 400],
    ['a check to try again later', new ServiceUnavailableException(), 503],
  ])(
    'answers %s with an error, so Apple sends it again',
    async (_, error, status) => {
      apple.notify.mockRejectedValue(error);

      await post({ signedPayload: 'a.b.c' }).expect(status);
    },
  );
});
