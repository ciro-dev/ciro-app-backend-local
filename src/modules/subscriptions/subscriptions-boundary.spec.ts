import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', '..');
const MODULE = join(SRC, 'modules', 'subscriptions');

// What only this module may name: its schema and repository files, its
// models and its collections.
const PRIVATE_PARTS =
  /subscriptions\/(schemas|repositories)\/|\bService(Product|ProductHistory|Subscription|BalanceEntry)\b|\bservice_(products|product_history|subscriptions|balance_entries)\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [path]
      : [];
  });
}

function naming(files: string[]): string[] {
  return files
    .filter((file) => PRIVATE_PARTS.test(readFileSync(file, 'utf8')))
    .map((file) => relative(SRC, file));
}

/**
 * Payment task 5: services read and change a balance only through
 * `SubscriptionsService`, so every change has an entry that explains it.
 * Payment task 6: they read products only through `ServiceProductsService`,
 * and only a super admin changes one.
 */
describe('subscriptions boundary', () => {
  const all = sourceFiles(SRC);
  const outside = all.filter((file) => !file.startsWith(MODULE + sep));

  it('reads the source tree, and sees the module use its own parts', () => {
    expect(naming(all)).toContain(
      join('modules', 'subscriptions', 'subscriptions.module.ts'),
    );
  });

  it('has no code outside the module that reaches its collections', () => {
    expect(naming(outside)).toEqual([]);
  });

  it.each([
    "import { ServiceSubscription } from '../subscriptions/schemas/service-subscription.schema';",
    "import { ServiceSubscriptionsRepository } from '../../modules/subscriptions/repositories/service-subscriptions.repository';",
    "@InjectModel('ServiceBalanceEntry')",
    'getModelToken(ServiceProduct.name)',
    "this.connection.collection('service_balance_entries')",
    'getModelToken(ServiceProductHistory.name)',
    "db.collection('service_product_history')",
  ])('recognizes %s', (line) => {
    expect(PRIVATE_PARTS.test(line)).toBe(true);
  });

  it.each([
    "import { SubscriptionsService } from '../subscriptions/subscriptions.service';",
    "import { TRANSLATION_SERVICE } from '../subscriptions/subscription-services';",
    "import { ServiceProductsService } from '../subscriptions/service-products.service';",
    'const packages: ServiceProductView[] = [];',
    'class FuelServiceProduct {}',
    "const name = 'service_products_v2';",
  ])('ignores %s', (line) => {
    expect(PRIVATE_PARTS.test(line)).toBe(false);
  });
});
