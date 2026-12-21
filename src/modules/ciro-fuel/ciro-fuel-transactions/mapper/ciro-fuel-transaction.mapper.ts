import { toIdString } from '../../mapper.utils';
import {
  CiroFuelTransactionAdminResponseDto,
  CiroFuelTransactionDetailResponseDto,
  CiroFuelTransactionResponseDto,
} from '../interface/ciro-fuel-transaction-response.dto';
import { CarMapper } from '../../cars/mapper/car.mapper';
import { PaymentVerificationMapper } from '../../payment-verifications/mapper/payment-verification.mapper';
import { PaymentVerification } from '../../payment-verifications/schemas/payment-verification.schema';
import { Types } from 'mongoose';
import { CiroFuelTransaction } from '../schemas/ciro-fuel-transaction.schema';

export class CiroFuelTransactionMapper {
  /** User-facing: leaves out the payment processing internals. */
  static toResponseDto(
    entity: CiroFuelTransaction,
  ): CiroFuelTransactionResponseDto {
    return {
      id: entity._id,
      amountPaid: entity.amountPaid,
      amountHalalas: entity.amountHalalas,
      amountRefueled: entity.amountRefueled,
      stationId: toIdString(entity.station),
      carId: toIdString(entity.car),
      driverId: toIdString(entity.driver),
      ownerId: toIdString(entity.owner),
      paymentVerificationId: toIdString(entity.paymentVerification),
      fuelType: entity.fuelType,
      status: entity.status,
      transferSucceededAt: entity.transferSucceededAt,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  /**
   * B-16. Needs the car, driver, station and paymentVerification populated
   * (`findDetailById`); an id-only reference falls back to what it can say.
   */
  static toDetailResponseDto(
    entity: CiroFuelTransaction,
  ): CiroFuelTransactionDetailResponseDto {
    const station = entity.station;
    const stationRef =
      station instanceof Types.ObjectId || !('_id' in station)
        ? { id: toIdString(station) }
        : {
            id: toIdString(station._id),
            name: station.name,
            address: station.address,
          };
    const session =
      entity.paymentVerification instanceof Types.ObjectId
        ? undefined
        : entity.paymentVerification;
    return {
      ...CiroFuelTransactionMapper.toResponseDto(entity),
      car: CarMapper.toCarSummaryResponseDto(entity.car),
      driver: CarMapper.toPopulatedUserResponseDto(
        entity.driver as Types.ObjectId,
      ),
      station: stationRef,
      unitPrice: session?.authoritativeUnitPrice ?? session?.unitPrice,
      readings: session ? PaymentVerificationMapper.readings(session) : {},
      evidence: {
        dashboardBefore: Boolean(session?.carDashboardImageBefore),
        pump: Boolean(session?.pumper_image),
        dashboardAfter: Boolean(session?.carDashboardImageAfter),
      },
    };
  }

  /** Adds the payment processing internals, for admins. */
  static toAdminResponseDto(
    entity: CiroFuelTransaction,
  ): CiroFuelTransactionAdminResponseDto {
    return {
      ...CiroFuelTransactionMapper.toResponseDto(entity),
      paymentProcessingStartedAt: entity.paymentProcessingStartedAt,
      paymentAttempt: entity.paymentAttempt,
      transferProviderReference: entity.transferProviderReference,
      failureReason: entity.failureReason,
    };
  }

  static toResponseDtos(
    entities: CiroFuelTransaction[],
  ): CiroFuelTransactionResponseDto[] {
    return entities.map((entity) => this.toResponseDto(entity));
  }
}
