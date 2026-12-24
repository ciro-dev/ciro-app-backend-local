import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { ClientSession, Connection } from 'mongoose';
import { Types } from 'mongoose';
import type { ServiceProductHistoryRepository } from './repositories/service-product-history.repository';
import type {
  ServiceProductRecord,
  ServiceProductsRepository,
} from './repositories/service-products.repository';
import type { ServiceProductHistory } from './schemas/service-product-history.schema';
import {
  APPLE_PRODUCT_NEVER_CHANGES,
  ServiceProductsService,
} from './service-products.service';
import { DEFAULT_SUBSCRIPTION_SERVICES } from './subscription-services';
import { SubscriptionInvariantError } from './subscriptions.service';

const ADMIN = new Types.ObjectId().toHexString();

function record(
  overrides: Partial<ServiceProductRecord> = {},
): ServiceProductRecord {
  return {
    _id: new Types.ObjectId(),
    service: 'translation',
    name: '60 minutes',
    type: 'pack',
    units: 3_600,
    priceHalalas: 1_900,
    active: true,
    sortOrder: 0,
    version: 1,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

const SNAPSHOT = {
  name: '60 minutes',
  type: 'pack',
  units: 3_600,
  priceHalalas: 1_900,
  appleProductId: null,
  active: true,
  sortOrder: 0,
};

describe('ServiceProductsService', () => {
  let session: ClientSession;
  let products: {
    findByService: jest.Mock;
    findById: jest.Mock;
    findByAppleProductId: jest.Mock;
    insert: jest.Mock;
    updateAtVersion: jest.Mock;
  };
  let changes: { insert: jest.Mock; findForProduct: jest.Mock };
  let service: ServiceProductsService;

  beforeEach(() => {
    // `runInTransaction` passes the session it started to the callback.
    const connection = {
      startSession: jest.fn(() => {
        const own = {
          withTransaction: async (fn: () => Promise<void>) => fn(),
          endSession: jest.fn(),
        };
        session = own as unknown as ClientSession;
        return Promise.resolve(own);
      }),
    } as unknown as Connection;
    products = {
      findByService: jest.fn().mockResolvedValue([]),
      findById: jest.fn().mockResolvedValue(null),
      findByAppleProductId: jest.fn().mockResolvedValue(null),
      insert: jest.fn(),
      updateAtVersion: jest.fn(),
    };
    changes = {
      insert: jest.fn().mockResolvedValue(undefined),
      findForProduct: jest.fn().mockResolvedValue([]),
    };
    service = new ServiceProductsService(
      connection,
      DEFAULT_SUBSCRIPTION_SERVICES,
      products as unknown as ServiceProductsRepository,
      changes as unknown as ServiceProductHistoryRepository,
    );
  });

  describe('create', () => {
    const input = {
      service: 'translation',
      name: '60 minutes',
      type: 'pack' as const,
      units: 3_600,
      priceHalalas: 1_900,
    };

    it('refuses a service the catalogue does not have, and writes nothing', async () => {
      await expect(
        service.create({ ...input, service: 'karaoke' }, ADMIN),
      ).rejects.toThrow(BadRequestException);
      expect(products.insert).not.toHaveBeenCalled();
    });

    it('saves version 1, turned on, with a history entry that has no before', async () => {
      const saved = record();
      products.insert.mockResolvedValue(saved);

      await expect(service.create(input, ADMIN)).resolves.toEqual({
        id: saved._id.toHexString(),
        service: 'translation',
        ...SNAPSHOT,
        version: 1,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      });
      expect(products.insert).toHaveBeenCalledWith(
        { ...input, active: true, sortOrder: 0, version: 1 },
        session,
      );
      expect(changes.insert).toHaveBeenCalledWith(
        {
          productId: saved._id,
          service: 'translation',
          version: 1,
          changedBy: new Types.ObjectId(ADMIN),
          changedAt: expect.any(Date) as Date,
          before: null,
          after: SNAPSHOT,
        },
        session,
      );
    });

    it('answers 409 when another product sells the same Apple product', async () => {
      products.insert.mockRejectedValue(
        Object.assign(new Error('E11000'), {
          code: 11000,
          keyPattern: { appleProductId: 1 },
        }),
      );

      await expect(
        service.create({ ...input, appleProductId: 'minutes.60' }, ADMIN),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('update', () => {
    it('refuses a change that sets nothing', async () => {
      await expect(
        service.update(
          new Types.ObjectId().toHexString(),
          { version: 1 },
          ADMIN,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(products.findById).not.toHaveBeenCalled();
    });

    it('answers 404 for a product that does not exist', async () => {
      await expect(
        service.update(
          new Types.ObjectId().toHexString(),
          { priceHalalas: 2_900, version: 1 },
          ADMIN,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('answers 409 with the current version for a change made from an old one', async () => {
      const current = record({ version: 3 });
      products.findById.mockResolvedValue(current);

      const attempt = service.update(
        current._id.toHexString(),
        { priceHalalas: 2_900, version: 2 },
        ADMIN,
      );

      await expect(attempt).rejects.toThrow(ConflictException);
      await expect(attempt).rejects.toThrow('the version is now 3');
      expect(products.updateAtVersion).not.toHaveBeenCalled();
    });

    it('writes nothing, and keeps the version, when nothing differs', async () => {
      const current = record();
      products.findById.mockResolvedValue(current);

      const result = await service.update(
        current._id.toHexString(),
        { priceHalalas: 1_900, active: true, version: 1 },
        ADMIN,
      );

      expect(result.version).toBe(1);
      expect(products.updateAtVersion).not.toHaveBeenCalled();
      expect(changes.insert).not.toHaveBeenCalled();
    });

    it('sets only what differs, and keeps the change with before and after', async () => {
      const current = record();
      const after = record({
        _id: current._id,
        priceHalalas: 2_900,
        version: 2,
      });
      products.findById.mockResolvedValue(current);
      products.updateAtVersion.mockResolvedValue(after);

      const result = await service.update(
        current._id.toHexString(),
        { name: '60 minutes', priceHalalas: 2_900, version: 1 },
        ADMIN,
      );

      expect(result).toMatchObject({ priceHalalas: 2_900, version: 2 });
      expect(products.updateAtVersion).toHaveBeenCalledWith(
        current._id,
        1,
        { priceHalalas: 2_900 },
        session,
      );
      expect(changes.insert).toHaveBeenCalledWith(
        {
          productId: current._id,
          service: 'translation',
          version: 2,
          changedBy: new Types.ObjectId(ADMIN),
          changedAt: expect.any(Date) as Date,
          before: SNAPSHOT,
          after: { ...SNAPSHOT, priceHalalas: 2_900 },
        },
        session,
      );
    });

    it('answers 409 when another change got there first', async () => {
      const current = record();
      products.findById
        .mockResolvedValueOnce(current)
        .mockResolvedValueOnce(record({ _id: current._id, version: 2 }));
      products.updateAtVersion.mockResolvedValue(null);

      const attempt = service.update(
        current._id.toHexString(),
        { active: false, version: 1 },
        ADMIN,
      );

      await expect(attempt).rejects.toThrow('the version is now 2');
      expect(changes.insert).not.toHaveBeenCalled();
    });

    describe('appleProductId', () => {
      it('sets it while the product has none, and keeps the change', async () => {
        const current = record();
        products.findById.mockResolvedValue(current);
        products.updateAtVersion.mockResolvedValue(
          record({
            _id: current._id,
            appleProductId: 'minutes.60',
            version: 2,
          }),
        );

        await expect(
          service.update(
            current._id.toHexString(),
            { appleProductId: 'minutes.60', version: 1 },
            ADMIN,
          ),
        ).resolves.toMatchObject({ appleProductId: 'minutes.60', version: 2 });
        expect(products.updateAtVersion).toHaveBeenCalledWith(
          current._id,
          1,
          { appleProductId: 'minutes.60' },
          session,
        );
        expect(changes.insert).toHaveBeenCalledWith(
          expect.objectContaining({
            before: SNAPSHOT,
            after: { ...SNAPSHOT, appleProductId: 'minutes.60' },
          }),
          session,
        );
      });

      it('never changes it once set, and writes nothing', async () => {
        const current = record({ appleProductId: 'minutes.60' });
        products.findById.mockResolvedValue(current);

        const attempt = service.update(
          current._id.toHexString(),
          { appleProductId: 'minutes.600', priceHalalas: 2_900, version: 1 },
          ADMIN,
        );

        await expect(attempt).rejects.toThrow(BadRequestException);
        await expect(attempt).rejects.toThrow(APPLE_PRODUCT_NEVER_CHANGES);
        expect(products.updateAtVersion).not.toHaveBeenCalled();
      });

      it('accepts the same value again, as a change of nothing', async () => {
        const current = record({ appleProductId: 'minutes.60' });
        products.findById.mockResolvedValue(current);

        await expect(
          service.update(
            current._id.toHexString(),
            { appleProductId: 'minutes.60', version: 1 },
            ADMIN,
          ),
        ).resolves.toMatchObject({ version: 1 });
        expect(products.updateAtVersion).not.toHaveBeenCalled();
      });

      it('answers 409 when another product sells it', async () => {
        const current = record();
        products.findById.mockResolvedValue(current);
        products.updateAtVersion.mockRejectedValue(
          Object.assign(new Error('E11000'), {
            code: 11000,
            keyPattern: { appleProductId: 1 },
          }),
        );

        const attempt = service.update(
          current._id.toHexString(),
          { appleProductId: 'minutes.60', version: 1 },
          ADMIN,
        );

        await expect(attempt).rejects.toThrow(ConflictException);
        await expect(attempt).rejects.toThrow(
          'Another product already sells the Apple product minutes.60',
        );
        expect(changes.insert).not.toHaveBeenCalled();
      });

      it('passes on any other failure', async () => {
        const current = record();
        products.findById.mockResolvedValue(current);
        const failure = new Error('MongoDB is down');
        products.updateAtVersion.mockRejectedValue(failure);

        await expect(
          service.update(
            current._id.toHexString(),
            { appleProductId: 'minutes.60', version: 1 },
            ADMIN,
          ),
        ).rejects.toBe(failure);
      });
    });
  });

  describe('history', () => {
    it('answers 404 for a product that does not exist', async () => {
      await expect(
        service.history(new Types.ObjectId().toHexString(), 50),
      ).rejects.toThrow(NotFoundException);
    });

    it('lists the changes the repository gives, newest first, with the limit', async () => {
      const product = record({ version: 2 });
      const admin = new Types.ObjectId(ADMIN);
      const changedAt = new Date('2026-12-02T00:00:00Z');
      products.findById.mockResolvedValue(product);
      changes.findForProduct.mockResolvedValue([
        {
          productId: product._id,
          service: 'translation',
          version: 2,
          changedBy: admin,
          changedAt,
          before: SNAPSHOT,
          after: { ...SNAPSHOT, active: false },
        },
        {
          productId: product._id,
          service: 'translation',
          version: 1,
          changedBy: admin,
          changedAt,
          before: null,
          after: SNAPSHOT,
        },
      ] as ServiceProductHistory[]);

      await expect(
        service.history(product._id.toHexString(), 10),
      ).resolves.toEqual([
        {
          version: 2,
          changedBy: ADMIN,
          changedAt,
          before: SNAPSHOT,
          after: { ...SNAPSHOT, active: false },
        },
        {
          version: 1,
          changedBy: ADMIN,
          changedAt,
          before: null,
          after: SNAPSHOT,
        },
      ]);
      expect(changes.findForProduct).toHaveBeenCalledWith(product._id, 10);
    });
  });

  describe('reads for the services that sell', () => {
    it('lists only active products, and the admin list includes the rest', async () => {
      await service.listActive('translation');
      await service.list('translation');

      expect(products.findByService.mock.calls).toEqual([
        ['translation', true],
        ['translation', false],
      ]);
    });

    it('finds a product that is turned off, but only in its own service', async () => {
      const product = record({ active: false });
      products.findById.mockResolvedValue(product);

      await expect(
        service.findForService(product._id.toHexString(), 'translation'),
      ).resolves.toMatchObject({ active: false, units: 3_600 });

      products.findById.mockResolvedValue(record({ service: 'other' }));
      await expect(
        service.findForService(product._id.toHexString(), 'translation'),
      ).resolves.toBeNull();
    });

    it('answers null for an ID that is not an ObjectId, without a query', async () => {
      await expect(
        service.findForService('not-an-id', 'translation'),
      ).resolves.toBeNull();
      expect(products.findById).not.toHaveBeenCalled();
    });

    it('finds the product an Apple product sells, also one turned off', async () => {
      products.findByAppleProductId.mockResolvedValue(
        record({ appleProductId: 'minutes.60', active: false }),
      );

      await expect(
        service.findByAppleProductId('minutes.60', 'translation'),
      ).resolves.toMatchObject({ appleProductId: 'minutes.60', active: false });
      expect(products.findByAppleProductId).toHaveBeenCalledWith('minutes.60');

      products.findByAppleProductId.mockResolvedValue(
        record({ appleProductId: 'minutes.60', service: 'other' }),
      );
      await expect(
        service.findByAppleProductId('minutes.60', 'translation'),
      ).resolves.toBeNull();
    });

    it('answers null for an empty Apple product, without a query', async () => {
      await expect(
        service.findByAppleProductId('', 'translation'),
      ).resolves.toBeNull();
      expect(products.findByAppleProductId).not.toHaveBeenCalled();
    });

    it('treats an unknown service from code as a bug', async () => {
      await expect(
        service.findByAppleProductId('minutes.60', 'karaoke'),
      ).rejects.toThrow(SubscriptionInvariantError);
      await expect(service.listActive('karaoke')).rejects.toThrow(
        SubscriptionInvariantError,
      );
      await expect(
        service.findForService(new Types.ObjectId().toHexString(), 'karaoke'),
      ).rejects.toThrow(SubscriptionInvariantError);
    });
  });
});
