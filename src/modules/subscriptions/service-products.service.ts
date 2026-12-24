import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { runInTransaction } from '../ciro-fuel/common/run-in-transaction';
import { isDuplicateKeyError } from '../wallet/ledger.errors';
import { ServiceProductHistoryRepository } from './repositories/service-product-history.repository';
import {
  ServiceProductsRepository,
  type ServiceProductChanges,
  type ServiceProductRecord,
} from './repositories/service-products.repository';
import {
  SUBSCRIPTION_SERVICES,
  type SubscriptionServiceCatalogue,
} from './subscription-services';
import type { ProductSnapshot, ProductType } from './subscription.types';
import { SubscriptionInvariantError } from './subscriptions.service';

/** A product, as the admin routes and the services that sell it see it. */
export interface ServiceProductView {
  id: string;
  service: string;
  name: string;
  type: ProductType;
  /** In the service's unit, such as seconds. Never changes. */
  units: number;
  priceHalalas: number;
  appleProductId: string | null;
  /** `false` stops selling the product. Products are never deleted. */
  active: boolean;
  sortOrder: number;
  /** Every change must send the version it was made from. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ServiceProductChangeView {
  /** The product's version after the change. */
  version: number;
  changedBy: string;
  changedAt: Date;
  /** `null` for the change that created the product. */
  before: ProductSnapshot | null;
  after: ProductSnapshot;
}

export interface NewProductInput {
  service: string;
  name: string;
  type: ProductType;
  units: number;
  priceHalalas: number;
  appleProductId?: string;
  active?: boolean;
  sortOrder?: number;
}

/** Leave a field out to keep it. */
export interface ProductChangeInput {
  /** The version the change was made from. */
  version: number;
  name?: string;
  priceHalalas?: number;
  active?: boolean;
  sortOrder?: number;
  /** Accepted only while the product has none. */
  appleProductId?: string;
}

/**
 * What a change may set. `units` never changes, so old payments match, and
 * `appleProductId` is set once.
 */
const CHANGEABLE = [
  'name',
  'priceHalalas',
  'active',
  'sortOrder',
  'appleProductId',
] as const;

export const APPLE_PRODUCT_NEVER_CHANGES =
  'appleProductId never changes once set: add a new package and turn this one off';

const OBJECT_ID = /^[0-9a-f]{24}$/i;

type ProductFields = Omit<ProductSnapshot, 'appleProductId'> & {
  appleProductId?: string | null;
};

function snapshotOf(product: ProductFields): ProductSnapshot {
  return {
    name: product.name,
    type: product.type,
    units: product.units,
    priceHalalas: product.priceHalalas,
    appleProductId: product.appleProductId ?? null,
    active: product.active,
    sortOrder: product.sortOrder,
  };
}

/** 409 when another product sells the Apple product; `err` otherwise. */
function duplicateAppleProduct(err: unknown, appleProductId?: string): unknown {
  return isDuplicateKeyError(err, 'appleProductId')
    ? new ConflictException(
        `Another product already sells the Apple product ${appleProductId ?? ''}`,
      )
    : err;
}

function view(product: ServiceProductRecord): ServiceProductView {
  return {
    id: product._id.toHexString(),
    service: product.service,
    ...snapshotOf(product),
    version: product.version,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
}

/**
 * The packages each service sells, and their prices (Payment task 6). Only
 * a super admin changes them, through the admin routes, and every change
 * is kept in the product's history. A payment copies the price when it
 * starts, so a change reaches new purchases only.
 */
@Injectable()
export class ServiceProductsService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @Inject(SUBSCRIPTION_SERVICES)
    private readonly services: SubscriptionServiceCatalogue,
    private readonly products: ServiceProductsRepository,
    private readonly changes: ServiceProductHistoryRepository,
  ) {}

  /** What `service` sells now, in the order the app shows it. */
  async listActive(service: string): Promise<ServiceProductView[]> {
    this.assertService(service);
    return (await this.products.findByService(service, true)).map(view);
  }

  /**
   * A product of `service`, also when it is turned off: a payment started
   * before still gets what it paid for. `null` when there is none.
   */
  async findForService(
    id: string,
    service: string,
  ): Promise<ServiceProductView | null> {
    this.assertService(service);
    if (!OBJECT_ID.test(id)) return null;
    const product = await this.products.findById(new Types.ObjectId(id));
    return product?.service === service ? view(product) : null;
  }

  /**
   * The product of `service` that the Apple product sells, also when it is
   * turned off: a transaction is paid for. `null` when there is none.
   */
  async findByAppleProductId(
    appleProductId: string,
    service: string,
  ): Promise<ServiceProductView | null> {
    this.assertService(service);
    if (typeof appleProductId !== 'string' || !appleProductId) return null;
    const product = await this.products.findByAppleProductId(appleProductId);
    return product?.service === service ? view(product) : null;
  }

  /** Every product of `service`, the ones turned off included. */
  async list(service: string): Promise<ServiceProductView[]> {
    this.refuseUnknownService(service);
    return (await this.products.findByService(service, false)).map(view);
  }

  /** Saves the product at version 1, with its first history entry. */
  async create(
    input: NewProductInput,
    adminId: string,
  ): Promise<ServiceProductView> {
    this.refuseUnknownService(input.service);
    const changedBy = this.adminObjectId(adminId);
    try {
      return await runInTransaction(this.connection, async (session) => {
        const product = await this.products.insert(
          {
            service: input.service,
            name: input.name,
            type: input.type,
            units: input.units,
            priceHalalas: input.priceHalalas,
            ...(input.appleProductId === undefined
              ? {}
              : { appleProductId: input.appleProductId }),
            active: input.active ?? true,
            sortOrder: input.sortOrder ?? 0,
            version: 1,
          },
          session,
        );
        await this.changes.insert(
          {
            productId: product._id,
            service: product.service,
            version: product.version,
            changedBy,
            changedAt: new Date(),
            before: null,
            after: snapshotOf(product),
          },
          session,
        );
        return view(product);
      });
    } catch (err) {
      throw duplicateAppleProduct(err, input.appleProductId);
    }
  }

  /**
   * Changes `name`, `priceHalalas`, `active` or `sortOrder`, and sets
   * `appleProductId` while the product has none. A change made from an old
   * version is refused, so two admins never overwrite each other. A change
   * that sets nothing new writes nothing.
   */
  async update(
    id: string,
    change: ProductChangeInput,
    adminId: string,
  ): Promise<ServiceProductView> {
    const sent = CHANGEABLE.filter((field) => change[field] !== undefined);
    if (sent.length === 0) {
      throw new BadRequestException(
        `Send at least one of ${CHANGEABLE.join(', ')}, with version`,
      );
    }
    const before = await this.current(id);
    if (before.version !== change.version) this.refuseOldVersion(before);
    const appleProductId = before.appleProductId ?? null;
    if (
      change.appleProductId !== undefined &&
      appleProductId !== null &&
      change.appleProductId !== appleProductId
    ) {
      throw new BadRequestException(APPLE_PRODUCT_NEVER_CHANGES);
    }

    const changes = Object.fromEntries(
      sent
        .filter((field) => change[field] !== before[field])
        .map((field) => [field, change[field]]),
    ) as ServiceProductChanges;
    if (Object.keys(changes).length === 0) return view(before);

    const changedBy = this.adminObjectId(adminId);
    let saved: ServiceProductRecord | null;
    try {
      saved = await runInTransaction(this.connection, async (session) => {
        const after = await this.products.updateAtVersion(
          before._id,
          before.version,
          changes,
          session,
        );
        if (!after) return null;
        await this.changes.insert(
          {
            productId: after._id,
            service: after.service,
            version: after.version,
            changedBy,
            changedAt: new Date(),
            before: snapshotOf(before),
            after: snapshotOf(after),
          },
          session,
        );
        return after;
      });
    } catch (err) {
      throw duplicateAppleProduct(err, change.appleProductId);
    }
    if (!saved) this.refuseOldVersion(await this.current(id));
    return view(saved);
  }

  /** Newest first. */
  async history(
    id: string,
    limit: number,
  ): Promise<ServiceProductChangeView[]> {
    const product = await this.current(id);
    const changes = await this.changes.findForProduct(product._id, limit);
    return changes.map((change) => ({
      version: change.version,
      changedBy: change.changedBy.toHexString(),
      changedAt: change.changedAt,
      before: change.before ? snapshotOf(change.before) : null,
      after: snapshotOf(change.after),
    }));
  }

  private isService(service: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.services, service);
  }

  /** For a service named by code: an unknown one is a bug. */
  private assertService(service: string): void {
    if (!this.isService(service)) {
      throw new SubscriptionInvariantError(
        `Unknown subscription service "${service}"`,
      );
    }
  }

  /** For a service named by an admin. */
  private refuseUnknownService(service: string): void {
    if (!this.isService(service)) {
      throw new BadRequestException(
        `There is no service "${service}". Services: ${Object.keys(this.services).join(', ')}`,
      );
    }
  }

  private adminObjectId(adminId: string): Types.ObjectId {
    if (!OBJECT_ID.test(adminId)) {
      throw new SubscriptionInvariantError(
        `adminId must be an ObjectId, got "${String(adminId)}"`,
      );
    }
    return new Types.ObjectId(adminId);
  }

  private async current(id: string): Promise<ServiceProductRecord> {
    const product = OBJECT_ID.test(id)
      ? await this.products.findById(new Types.ObjectId(id))
      : null;
    if (!product) throw new NotFoundException(`There is no product ${id}`);
    return product;
  }

  private refuseOldVersion(product: ServiceProductRecord): never {
    throw new ConflictException(
      `The product was changed by someone else. Read it again: the version is now ${product.version}`,
    );
  }
}
