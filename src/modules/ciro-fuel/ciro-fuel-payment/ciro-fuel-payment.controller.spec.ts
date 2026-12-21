import { Test, TestingModule } from '@nestjs/testing';
import { CiroFuelPaymentController } from './ciro-fuel-payment.controller';
import { CiroFuelPaymentService } from './ciro-fuel-payment.service';

describe('CiroFuelPaymentController', () => {
  let controller: CiroFuelPaymentController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CiroFuelPaymentController],
      providers: [
        {
          provide: CiroFuelPaymentService,
          useValue: {
            createCheckout: jest.fn(),
            getPayment: jest.fn(),
            handleWebhook: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<CiroFuelPaymentController>(
      CiroFuelPaymentController,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
