import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { CiroFuelPaymentController } from '../ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.controller';
import { PaymentsService } from './payments.service';
import { PaymentsWebhookController } from './payments-webhook.controller';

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
        providers: [{ provide: PaymentsService, useValue: payments }],
      }).compile();
      // The body parsers and the validation pipe of main.ts.
      app = moduleRef.createNestApplication({ rawBody: true });
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        }),
      );
      await app.init();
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
