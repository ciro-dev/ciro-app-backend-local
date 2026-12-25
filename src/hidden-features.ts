import { NotFoundException } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import { AllowanceRequestsController } from './modules/allowance-requests/allowance-requests.controller';
import { AllowanceController } from './modules/allowance/allowance.controller';
import { CardsController } from './modules/cards/cards.controller';
import { CarOwnershipsController } from './modules/ciro-fuel/car-ownerships/car-ownerships.controller';
import { CarsController } from './modules/ciro-fuel/cars/cars.controller';
import { CiroFuelPaymentController } from './modules/ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.controller';
import { CiroFuelTransactionsController } from './modules/ciro-fuel/ciro-fuel-transactions/ciro-fuel-transactions.controller';
import { DriverInvitationsController } from './modules/ciro-fuel/driver-invitations/driver-invitations.controller';
import { FuelPricesController } from './modules/ciro-fuel/fuel-prices/fuel-prices.controller';
import { OwnerDriversController } from './modules/ciro-fuel/owner-drivers/owner-drivers.controller';
import { PaymentVerificationsController } from './modules/ciro-fuel/payment-verifications/payment-verifications.controller';
import { StationsController } from './modules/ciro-fuel/stations/stations.controller';
import { FamilyController } from './modules/family/family.controller';
import { WalletController } from './modules/wallet/wallet.controller';

/**
 * Ciro Fuel, the wallet and the kids allowance. Version 1 does not show them:
 * they hold and move money, and that first needs a licence, a card issuer and
 * a transfer provider. In production their routes answer 404. Their modules
 * stay, because account deletion uses them.
 *
 * To open a feature, take its controllers out of this list.
 */
export const HIDDEN_CONTROLLERS: Type[] = [
  StationsController,
  FuelPricesController,
  CarsController,
  CarOwnershipsController,
  DriverInvitationsController,
  OwnerDriversController,
  PaymentVerificationsController,
  CiroFuelTransactionsController,
  CiroFuelPaymentController,
  WalletController,
  FamilyController,
  CardsController,
  AllowanceController,
  AllowanceRequestsController,
];

/** Middleware: as if the route did not exist, also for somebody signed in. */
export function answerNotFound(): never {
  throw new NotFoundException();
}
