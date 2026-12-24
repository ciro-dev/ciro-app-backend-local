/** What a service's balance counts. */
export interface SubscriptionServiceDefinition {
  /** One unit of the balance, such as `second`. */
  readonly unit: string;
}

export type SubscriptionServiceCatalogue = Readonly<
  Record<string, SubscriptionServiceDefinition>
>;

/** Live translation in calls and talk and translate share this balance. */
export const TRANSLATION_SERVICE = 'translation';

/**
 * The services that keep a balance per user (Payment task 5). A new paid
 * service needs one entry here, its products in `service_products` and a
 * payment handler. The payments module and the other services do not
 * change.
 */
export const DEFAULT_SUBSCRIPTION_SERVICES: SubscriptionServiceCatalogue = {
  [TRANSLATION_SERVICE]: { unit: 'second' },
};

/** Injection token of the catalogue. Tests override it to add a service. */
export const SUBSCRIPTION_SERVICES = Symbol('SUBSCRIPTION_SERVICES');
