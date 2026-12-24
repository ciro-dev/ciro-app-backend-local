export const CIRO_FUEL_TRANSFER_PROVIDER = Symbol(
  'CIRO_FUEL_TRANSFER_PROVIDER',
);

/**
 * Pays the station for a fuel purchase. The provider resolves the owner's
 * funding source and the station's account from these ids.
 */
export interface CiroFuelTransferRequest {
  ownerId: string;
  stationId: string;
  amountMinor: number;
  currency: 'SAR';
  /**
   * The fuel transaction id, the same on every attempt: a retry after a crash
   * between the transfer and recording its success must not pay twice.
   */
  idempotencyKey: string;
}

export interface CiroFuelTransferResult {
  providerReference: string;
}

export interface CiroFuelTransferProvider {
  /**
   * False when this provider cannot pay a station real money. Callers then
   * refuse the fuel payment before the owner's wallet is charged.
   */
  readonly available: boolean;
  transfer(request: CiroFuelTransferRequest): Promise<CiroFuelTransferResult>;
}
