/**
 * `active` until a plan ends. Packs never end. Nothing sets `expired` or
 * `cancelled` yet: monthly renewal is a later task.
 */
export const SUBSCRIPTION_STATUSES = [
  'active',
  'expired',
  'cancelled',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/**
 * Why a balance changed: the first free units, a paid product, time used,
 * a hand-made change by a super admin, or a refund. A refund entry takes a
 * purchase back (negative units), or gives back what a reversed refund took
 * (positive units).
 */
export const BALANCE_ENTRY_REASONS = [
  'welcome',
  'purchase',
  'usage',
  'admin',
  'refund',
] as const;
export type BalanceEntryReason = (typeof BALANCE_ENTRY_REASONS)[number];

/**
 * The reasons `grant` accepts. `usage` comes only from `consume`, and
 * `refund` only from `takeBack` and `giveBack`.
 */
export type GrantReason = Exclude<BalanceEntryReason, 'usage' | 'refund'>;
export const GRANT_REASONS: readonly GrantReason[] = [
  'welcome',
  'purchase',
  'admin',
];

/** A `pack` adds its units once and never expires. A `monthly` plan renews. */
export const PRODUCT_TYPES = ['pack', 'monthly'] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

/** A product's fields at one version, as its history keeps them. */
export interface ProductSnapshot {
  name: string;
  type: ProductType;
  units: number;
  priceHalalas: number;
  appleProductId: string | null;
  active: boolean;
  sortOrder: number;
}
