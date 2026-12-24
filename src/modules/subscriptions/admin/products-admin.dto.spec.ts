import {
  type ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import {
  CreateProductDto,
  ListProductsQueryDto,
  ProductHistoryQueryDto,
  UNITS_NEVER_CHANGE,
  UpdateProductDto,
} from './products-admin.dto';

// The options of the global pipe in `src/main.ts`.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});

const body = (metatype: ArgumentMetadata['metatype'], value: unknown) =>
  pipe.transform(value, { type: 'body', metatype });
const query = (metatype: ArgumentMetadata['metatype'], value: unknown) =>
  pipe.transform(value, { type: 'query', metatype });

/** The messages of the 400 the pipe answers with. */
async function refusal(attempt: Promise<unknown>): Promise<string[]> {
  try {
    await attempt;
  } catch (err) {
    if (!(err instanceof BadRequestException)) throw err;
    const { message } = err.getResponse() as { message: string | string[] };
    return Array.isArray(message) ? message : [message];
  }
  throw new Error('The pipe accepted the value');
}

/** The fields the 400 names: class-validator starts each message with one. */
async function refusedFields(attempt: Promise<unknown>): Promise<string[]> {
  const messages = await refusal(attempt);
  return [...new Set(messages.map((message) => message.split(' ')[0]))];
}

const NEW_PACK = {
  service: 'translation',
  name: '60 minutes',
  type: 'pack',
  units: 3_600,
  priceHalalas: 1_900,
};

// Not a whole number above 0, or not a JSON number at all.
const NOT_A_COUNT = [0, -1, 1.5, '100', true, null, 1e16];

describe('products admin DTOs', () => {
  describe('CreateProductDto', () => {
    it('accepts a pack and a monthly plan, and trims the name', async () => {
      await expect(
        body(CreateProductDto, { ...NEW_PACK, name: '  60 minutes ' }),
      ).resolves.toEqual(Object.assign(new CreateProductDto(), NEW_PACK));
      await expect(
        body(CreateProductDto, {
          ...NEW_PACK,
          type: 'monthly',
          appleProductId: 'minutes.60',
          sortOrder: 2,
          active: false,
        }),
      ).resolves.toMatchObject({ type: 'monthly', active: false });
    });

    it.each(NOT_A_COUNT)('refuses %p minutes or halalas', async (value) => {
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, units: value }),
        ),
      ).toEqual(['units']);
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, priceHalalas: value }),
        ),
      ).toEqual(['priceHalalas']);
    });

    it('refuses a type it does not sell, and a blank name', async () => {
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, type: 'yearly' }),
        ),
      ).toEqual(['type']);
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, name: '   ' }),
        ),
      ).toEqual(['name']);
    });

    it('refuses a switch or an order sent as text, and a null', async () => {
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, active: 'false' }),
        ),
      ).toEqual(['active']);
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, sortOrder: '1' }),
        ),
      ).toEqual(['sortOrder']);
      expect(
        await refusedFields(
          body(CreateProductDto, { ...NEW_PACK, appleProductId: null }),
        ),
      ).toEqual(['appleProductId']);
    });

    it('refuses who made the change, and a version', async () => {
      expect(
        await refusal(
          body(CreateProductDto, { ...NEW_PACK, changedBy: 'x', version: 7 }),
        ),
      ).toEqual([
        'property changedBy should not exist',
        'property version should not exist',
      ]);
    });
  });

  describe('UpdateProductDto', () => {
    it("accepts the plan's example: a new price with the version", async () => {
      await expect(
        body(UpdateProductDto, { priceHalalas: 1_900, version: 3 }),
      ).resolves.toEqual(
        Object.assign(new UpdateProductDto(), {
          priceHalalas: 1_900,
          version: 3,
        }),
      );
    });

    it.each([7_200, null])(
      'refuses units of %p, with the reason',
      async (units) => {
        expect(
          await refusal(body(UpdateProductDto, { units, version: 3 })),
        ).toEqual([UNITS_NEVER_CHANGE]);
      },
    );

    it('refuses a change without a version, or with one sent as text', async () => {
      expect(
        await refusedFields(body(UpdateProductDto, { priceHalalas: 1_900 })),
      ).toEqual(['version']);
      expect(
        await refusedFields(
          body(UpdateProductDto, { priceHalalas: 1_900, version: '3' }),
        ),
      ).toEqual(['version']);
    });

    it.each(NOT_A_COUNT)('refuses a price of %p', async (priceHalalas) => {
      expect(
        await refusedFields(
          body(UpdateProductDto, { priceHalalas, version: 3 }),
        ),
      ).toEqual(['priceHalalas']);
    });

    it.each(['type', 'service', 'changedBy', 'updatedBy'])(
      'refuses %s',
      async (field) => {
        expect(
          await refusal(body(UpdateProductDto, { [field]: 'x', version: 3 })),
        ).toEqual([`property ${field} should not exist`]);
      },
    );

    it('accepts the Apple product: the service sets it only while it is empty', async () => {
      await expect(
        body(UpdateProductDto, { appleProductId: 'minutes.60', version: 3 }),
      ).resolves.toEqual(
        Object.assign(new UpdateProductDto(), {
          appleProductId: 'minutes.60',
          version: 3,
        }),
      );
    });

    it.each([null, '', 60])(
      'refuses an Apple product of %p',
      async (appleProductId) => {
        expect(
          await refusedFields(
            body(UpdateProductDto, { appleProductId, version: 3 }),
          ),
        ).toEqual(['appleProductId']);
      },
    );
  });

  describe('queries', () => {
    it('needs the service to list', async () => {
      expect(await refusedFields(query(ListProductsQueryDto, {}))).toEqual([
        'service',
      ]);
    });

    it('reads the history limit from the query string, from 1 to 200', async () => {
      await expect(
        query(ProductHistoryQueryDto, { limit: '50' }),
      ).resolves.toEqual(
        Object.assign(new ProductHistoryQueryDto(), { limit: 50 }),
      );
      await expect(query(ProductHistoryQueryDto, {})).resolves.toEqual(
        new ProductHistoryQueryDto(),
      );
      for (const limit of ['0', '201', '1.5', 'all']) {
        expect(
          await refusedFields(query(ProductHistoryQueryDto, { limit })),
        ).toEqual(['limit']);
      }
    });
  });
});
