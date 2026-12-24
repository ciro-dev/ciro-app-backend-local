import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../../../common/guards/super-admin.guard';
import type { AuthedRequest } from '../../../common/types/authed-request';
import type { ServiceProductsService } from '../service-products.service';
import { ProductsAdminController } from './products-admin.controller';
import { CreateProductDto, UpdateProductDto } from './products-admin.dto';

describe('ProductsAdminController', () => {
  const ID = '0123456789abcdef01234567';
  const req = {
    user: { userId: 'admin-from-token', phoneNumber: '+966500000000' },
  } as AuthedRequest;
  let products: Record<'list' | 'create' | 'update' | 'history', jest.Mock>;
  let controller: ProductsAdminController;

  beforeEach(() => {
    products = {
      list: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: ID }),
      update: jest.fn().mockResolvedValue({ id: ID }),
      history: jest.fn().mockResolvedValue([]),
    };
    controller = new ProductsAdminController(
      products as unknown as ServiceProductsService,
    );
  });

  it('checks the token first, then the super admin role in the database', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ProductsAdminController),
    ).toEqual([JwtAuthGuard, SuperAdminGuard]);
  });

  it('takes who made a change from the token', async () => {
    const created = Object.assign(new CreateProductDto(), {
      service: 'translation',
      name: '60 minutes',
      type: 'pack',
      units: 3_600,
      priceHalalas: 1_900,
    });
    const change = Object.assign(new UpdateProductDto(), {
      priceHalalas: 1_900,
      version: 3,
    });

    await controller.create(created, req);
    await controller.update(ID, change, req);

    expect(products.create).toHaveBeenCalledWith(created, 'admin-from-token');
    expect(products.update).toHaveBeenCalledWith(
      ID,
      change,
      'admin-from-token',
    );
  });

  it('answers lists as items, and shows 50 changes unless told', async () => {
    await expect(controller.list({ service: 'translation' })).resolves.toEqual({
      items: [],
    });
    await expect(controller.history(ID, {})).resolves.toEqual({ items: [] });
    await controller.history(ID, { limit: 5 });

    expect(products.list).toHaveBeenCalledWith('translation');
    expect(products.history.mock.calls).toEqual([
      [ID, 50],
      [ID, 5],
    ]);
  });
});
