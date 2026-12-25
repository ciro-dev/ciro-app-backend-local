import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { CiroFuelTransactionsController } from './ciro-fuel-transactions.controller';
import { CiroFuelTransactionsService } from './ciro-fuel-transactions.service';
import { CiroFuelTransactionMapper } from './mapper/ciro-fuel-transaction.mapper';
import { FuelTypes } from '../fuel-prices/enum/fuel-types-enum';
import { TransactionStatus } from './enum/transaction-status.enum';
import { CiroFuelTransaction } from './schemas/ciro-fuel-transaction.schema';

describe('CiroFuelTransactionsController', () => {
  let controller: CiroFuelTransactionsController;
  const service = {
    create: jest.fn(),
    findById: jest.fn(),
    findDetailByIdFor: jest.fn(),
    findPageByOwnerId: jest.fn(),
    findPageByDriverId: jest.fn(),
  };
  const userId = '507f1f77bcf86cd799439014';
  const req = { user: { userId } };
  const transaction: CiroFuelTransaction = {
    _id: '3f2b6c1e-8a4d-4f7e-9b1a-2c3d4e5f6a7b',
    amountPaid: 20,
    amountHalalas: 2000,
    amountRefueled: 5,
    station: new Types.ObjectId('507f1f77bcf86cd799439011'),
    car: new Types.ObjectId('507f1f77bcf86cd799439012'),
    driver: new Types.ObjectId('507f1f77bcf86cd799439013'),
    owner: new Types.ObjectId('507f1f77bcf86cd799439014'),
    paymentVerification: new Types.ObjectId('507f1f77bcf86cd799439015'),
    fuelType: FuelTypes.GASOLINE_91,
    status: TransactionStatus.PENDING,
    paymentAttempt: 0,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CiroFuelTransactionsController],
      providers: [
        {
          provide: CiroFuelTransactionsService,
          useValue: service,
        },
        // AdminKeyGuard on the admin routes is instantiated with the module.
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: {} },
      ],
    }).compile();

    controller = module.get<CiroFuelTransactionsController>(
      CiroFuelTransactionsController,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('gets the detail of a transaction the caller is part of (B-16)', async () => {
    service.findDetailByIdFor.mockResolvedValue(transaction);

    await expect(controller.findById(req, transaction._id)).resolves.toEqual(
      CiroFuelTransactionMapper.toDetailResponseDto(transaction),
    );
    expect(service.findDetailByIdFor).toHaveBeenCalledWith(
      transaction._id,
      userId,
    );
  });

  describe('lists', () => {
    const query = { limit: 10 };
    const page = { items: [transaction], nextCursor: 'next' };
    const expectedPage = {
      items: CiroFuelTransactionMapper.toResponseDtos([transaction]),
      nextCursor: 'next',
    };

    it("lists a page of the caller's paid transactions", async () => {
      service.findPageByOwnerId.mockResolvedValue(page);

      await expect(controller.findMine(req, query)).resolves.toEqual(
        expectedPage,
      );
      expect(service.findPageByOwnerId).toHaveBeenCalledWith(userId, query);
    });

    it("lists a page of the caller's driven transactions", async () => {
      service.findPageByDriverId.mockResolvedValue(page);

      await expect(controller.findDriven(req, query)).resolves.toEqual(
        expectedPage,
      );
      expect(service.findPageByDriverId).toHaveBeenCalledWith(userId, query);
    });

    it('hides the payment internals from users', async () => {
      service.findPageByOwnerId.mockResolvedValue(page);

      const result = await controller.findMine(req, query);

      expect(result.items[0]).not.toHaveProperty('paymentAttempt');
      expect(result.items[0]).not.toHaveProperty('failureReason');
    });

    it('admin-lists a page of transactions by owner', async () => {
      service.findPageByOwnerId.mockResolvedValue(page);
      const ownerId = (transaction.owner as Types.ObjectId).toString();

      await expect(
        controller.findAllByOwnerId(ownerId, query),
      ).resolves.toEqual({
        items: [CiroFuelTransactionMapper.toAdminResponseDto(transaction)],
        nextCursor: 'next',
      });
      expect(service.findPageByOwnerId).toHaveBeenCalledWith(ownerId, query);
    });
  });

  it('admin-gets any transaction', async () => {
    service.findById.mockResolvedValue(transaction);

    await expect(controller.adminFindById(transaction._id)).resolves.toEqual(
      CiroFuelTransactionMapper.toAdminResponseDto(transaction),
    );
    expect(service.findById).toHaveBeenCalledWith(transaction._id);
  });
});
