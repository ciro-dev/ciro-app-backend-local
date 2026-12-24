import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { unlink } from 'fs/promises';
import { join } from 'path';
import { FuelTypes } from '../fuel-prices/enum/fuel-types-enum';
import { CreatePaymentVerificationDto } from './dto/create-payment-verification.dto';
import { CreatePumpReadingDto } from './dto/create-pump-reading.dto';
import { CreateDashboardAfterDto } from './dto/create-dashboard-after.dto';
import { PaymentVerificationRejectionReason } from './enum/payment-verification-rejection-reason.enum';
import { PaymentVerificationStatus } from './enum/payment-verification-status.enum';
import { PaymentVerificationsRepository } from './payment-verifications.repository';
import { PaymentVerificationsService } from './payment-verifications.service';
import { CarsService } from '../cars/cars.service';
import { FuelPricesService } from '../fuel-prices/fuel-prices.service';
import { StationsService } from '../stations/stations.service';
import { CiroFuelTransactionsService } from '../ciro-fuel-transactions/ciro-fuel-transactions.service';
import { CIRO_FUEL_TRANSFER_PROVIDER } from '../ciro-fuel-transactions/payment-transfer.provider';
import { FuelNotificationsService } from '../ciro-fuel-transactions/fuel-notifications.service';
import { WalletService } from '../../wallet/wallet.service';
import { PushService } from '../../notifications/push.service';
import {
  AWAITING_OWNER_REVIEW,
  CAR_OWNER_CHANGED,
  CIRO_FUEL_MANUAL_REVIEW_TTL_MS,
  DRIVER_NO_LONGER_ASSIGNED,
  EVIDENCE_PURGE_BATCH,
  MANUAL_REVIEW_ALREADY_DECIDED,
  MANUAL_REVIEW_EXPIRED,
  PAYMENT_VERIFICATION_UPLOAD_DIR,
  PUSH_MANUAL_REVIEW_DECIDED,
  PUSH_MANUAL_REVIEW_REQUESTED,
  READINGS_REQUIRED,
} from './consts/payment-verification.constants';
import type {
  PaymentVerification,
  PaymentVerificationDocument,
} from './schemas/payment-verification.schema';

jest.mock('./utils/image-signature.util', () => ({
  hasValidImageSignature: jest.fn().mockResolvedValue(true),
}));

jest.mock('fs/promises', () => ({
  ...jest.requireActual<object>('fs/promises'),
  unlink: jest.fn(),
  access: jest.fn(),
  mkdir: jest.fn(),
}));

describe('PaymentVerificationsService', () => {
  let service: PaymentVerificationsService;
  let repository: Record<string, jest.Mock>;
  let carsService: {
    findActiveByNfcId: jest.Mock;
    findById: jest.Mock;
  };
  let stationsService: {
    findNearbyStation: jest.Mock;
    findByIdUncached: jest.Mock;
  };
  let fuelPricesService: {
    getCurrent: jest.Mock;
    getCurrentUncached: jest.Mock;
  };
  let ciroFuelTransactionsService: {
    createFromVerification: jest.Mock;
    findByPaymentVerification: jest.Mock;
  };
  let walletService: { findUserWallet: jest.Mock };
  let notifications: { sessionRejected: jest.Mock };
  let pushService: { sendToUser: jest.Mock };
  let transferProvider: { available: boolean; transfer: jest.Mock };
  let lastUpdate: Partial<PaymentVerification> | undefined;
  const unlinkMock = unlink as jest.Mock;

  const driverId = '507f1f77bcf86cd799439011';
  const otherUserId = '507f1f77bcf86cd799439015';
  const carId = new Types.ObjectId('507f1f77bcf86cd799439013');
  const stationId = '507f1f77bcf86cd799439012';
  const verificationId = '507f1f77bcf86cd799439014';
  const file = {
    filename: 'image.jpg',
    path: '/tmp/image.jpg',
    mimetype: 'image/jpeg',
  } as Express.Multer.File;
  const startDto: CreatePaymentVerificationDto = {
    nfcId: 'nfc-tag-1',
    lng: -73.9857,
    lat: 40.7484,
  };
  const pumpDto: CreatePumpReadingDto = {
    fuelType: FuelTypes.GASOLINE_91,
    liters: 41.2,
    unitPrice: 2.18,
    totalAmount: 89.82,
  };
  const car = {
    _id: carId,
    owner: new Types.ObjectId(driverId),
    drivers: [],
    fuelType: FuelTypes.GASOLINE_91,
    tankCapacity: 60,
  };
  const station = {
    _id: new Types.ObjectId(stationId),
    fuelTypes: [FuelTypes.GASOLINE_91],
  };

  const verification = (
    status: PaymentVerificationStatus,
    changes: Partial<PaymentVerification> = {},
  ): PaymentVerificationDocument =>
    ({
      _id: new Types.ObjectId(verificationId),
      car: carId,
      driver: new Types.ObjectId(driverId),
      station: new Types.ObjectId(stationId),
      status,
      carDashboardImageBefore: 'before.jpg',
      pumper_image: 'pump.jpg',
      carDashboardImageAfter: 'after.jpg',
      fuelType: FuelTypes.GASOLINE_91,
      liters: 41.2,
      unitPrice: 2.18,
      totalAmount: 89.82,
      currentTankLevelLiters: 10,
      carFuelTypeSnapshot: FuelTypes.GASOLINE_91,
      carTankCapacitySnapshot: 60,
      carOwnerIdSnapshot: driverId,
      ...changes,
    }) as PaymentVerificationDocument;

  beforeEach(async () => {
    lastUpdate = undefined;
    unlinkMock.mockReset().mockResolvedValue(undefined);
    repository = {
      expireStaleForCar: jest.fn().mockResolvedValue(undefined),
      create: jest
        .fn()
        .mockResolvedValue(verification(PaymentVerificationStatus.NFC_SCANNED)),
      findByIdForDriver: jest
        .fn()
        .mockResolvedValue(
          verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING),
        ),
      findById: jest.fn(),
      findActiveForDriver: jest.fn().mockResolvedValue(null),
      cancelOpenForDriver: jest.fn(),
      findPageForDriver: jest.fn(),
      findByIdForParticipant: jest
        .fn()
        .mockResolvedValue(
          verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING),
        ),
      findManualReviewForOwner: jest.fn(),
      findPendingReviewPageForOwner: jest.fn(),
      markManualReviewRequested: jest.fn(),
      submitForManualReview: jest.fn(),
      decideManualReview: jest.fn(),
      expireManualReview: jest.fn().mockResolvedValue(undefined),
      expireAllStale: jest.fn().mockResolvedValue(0),
      findWithEvidenceToPurge: jest.fn().mockResolvedValue([]),
      markImagesDeleted: jest.fn().mockResolvedValue(undefined),
      updateForDriverAtStatus: jest
        .fn()
        .mockImplementation(
          (
            _id: string,
            _driverId: string,
            expectedStatus: PaymentVerificationStatus,
            changes: Partial<PaymentVerification>,
          ) => {
            lastUpdate = changes;
            return Promise.resolve(
              verification(changes.status ?? expectedStatus, changes),
            );
          },
        ),
    };
    carsService = {
      findActiveByNfcId: jest.fn().mockResolvedValue(car),
      findById: jest.fn().mockResolvedValue(car),
    };
    stationsService = {
      findNearbyStation: jest.fn().mockResolvedValue(station),
      findByIdUncached: jest.fn().mockResolvedValue(station),
    };
    const prices = {
      gasoline_91: 2.18,
      gasoline_95: 2.33,
      gasoline_98: 2.5,
      diesel: 1.15,
      kerosene: 1.33,
    };
    fuelPricesService = {
      // Cached read for the wallet hint (B-15), uncached for charging.
      getCurrent: jest.fn().mockResolvedValue(prices),
      getCurrentUncached: jest.fn().mockResolvedValue(prices),
    };
    ciroFuelTransactionsService = {
      createFromVerification: jest.fn().mockResolvedValue(undefined),
      findByPaymentVerification: jest.fn().mockResolvedValue(null),
    };
    pushService = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    transferProvider = { available: true, transfer: jest.fn() };

    walletService = {
      findUserWallet: jest
        .fn()
        .mockResolvedValue({ balanceHalalas: 1_000_000 }),
    };
    notifications = { sessionRejected: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentVerificationsService,
        { provide: PaymentVerificationsRepository, useValue: repository },
        { provide: CarsService, useValue: carsService },
        { provide: StationsService, useValue: stationsService },
        { provide: FuelPricesService, useValue: fuelPricesService },
        {
          provide: CiroFuelTransactionsService,
          useValue: ciroFuelTransactionsService,
        },
        { provide: WalletService, useValue: walletService },
        { provide: FuelNotificationsService, useValue: notifications },
        { provide: PushService, useValue: pushService },
        { provide: CIRO_FUEL_TRANSFER_PROVIDER, useValue: transferProvider },
      ],
    }).compile();

    service = module.get<PaymentVerificationsService>(
      PaymentVerificationsService,
    );
  });

  describe('start', () => {
    it('starts a verification with the car snapshots', async () => {
      await service.start(driverId, startDto);

      expect(stationsService.findNearbyStation).toHaveBeenCalledWith(
        startDto.lng,
        startDto.lat,
      );
      expect(stationsService.findByIdUncached).not.toHaveBeenCalled();
      expect(repository.create).toHaveBeenCalledWith({
        carId,
        driverId,
        stationId: station._id,
        carFuelTypeSnapshot: FuelTypes.GASOLINE_91,
        carTankCapacitySnapshot: 60,
        carOwnerIdSnapshot: driverId,
      });
    });

    it('allows a driver assigned to the scanned car', async () => {
      carsService.findActiveByNfcId.mockResolvedValue({
        ...car,
        owner: new Types.ObjectId(otherUserId),
        drivers: [new Types.ObjectId(driverId)],
      });

      await service.start(driverId, startDto);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ carOwnerIdSnapshot: otherUserId }),
      );
    });

    it('rejects a driver not associated with the scanned car', async () => {
      carsService.findActiveByNfcId.mockResolvedValue({
        ...car,
        owner: new Types.ObjectId(otherUserId),
        drivers: [],
      });

      await expect(service.start(driverId, startDto)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('passes on the 404 for NFC tags without an active car', async () => {
      carsService.findActiveByNfcId.mockRejectedValue(
        new NotFoundException('Car not found'),
      );

      await expect(service.start(driverId, startDto)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('maps a second active session for the car to 409', async () => {
      repository.create.mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
      );

      await expect(service.start(driverId, startDto)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('refuses with 503 before any lookup when no provider can pay the station', async () => {
      transferProvider.available = false;

      const error: unknown = await service.start(driverId, startDto).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as ServiceUnavailableException).getResponse()).toEqual({
        error: 'FUEL_PAYMENTS_UNAVAILABLE',
        message: 'Fuel payments are not available yet',
      });
      expect(carsService.findActiveByNfcId).not.toHaveBeenCalled();
      expect(stationsService.findNearbyStation).not.toHaveBeenCalled();
      expect(repository.expireStaleForCar).not.toHaveBeenCalled();
      expect(repository.create).not.toHaveBeenCalled();
    });
  });

  describe('uploads', () => {
    it('stores the bare file name, not a public URL', async () => {
      await service.uploadDashboardBefore(verificationId, driverId, {}, file);

      expect(lastUpdate).toEqual({
        carDashboardImageBefore: 'image.jpg',
        status: PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING,
      });
    });

    it('requires the dashboard-before photo before accepting a pump reading', async () => {
      repository.updateForDriverAtStatus.mockResolvedValue(null);
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.NFC_SCANNED),
      );

      await expect(
        service.uploadPumpReading(verificationId, driverId, pumpDto, file),
      ).rejects.toBeInstanceOf(ConflictException);
      // The rejected upload is removed from disk.
      expect(unlinkMock).toHaveBeenCalledWith(file.path);
    });

    it('requires an image for each evidence upload', async () => {
      await expect(
        service.uploadDashboardBefore(verificationId, driverId, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });

    it('checks the tank level against the snapshot, without a car fetch', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );
      const dto: CreateDashboardAfterDto = { currentTankLevelLiters: 61 };

      await expect(
        service.uploadDashboardAfter(verificationId, driverId, dto, file),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(carsService.findById).not.toHaveBeenCalled();
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });
  });

  describe('complete', () => {
    it('accepts a verification whose values match the car, station and price', async () => {
      await service.complete(verificationId, driverId);

      expect(repository.updateForDriverAtStatus).toHaveBeenCalledWith(
        verificationId,
        driverId,
        PaymentVerificationStatus.DASHBOARD_AFTER_FUELING,
        expect.objectContaining({
          authoritativeUnitPrice: 2.18,
          calculatedTotalAmount: 89.82,
          rejectionReasons: [],
          stationFuelTypesSnapshot: [FuelTypes.GASOLINE_91],
          status: PaymentVerificationStatus.ACCEPTED,
        }),
        expect.any(Date),
      );
      expect(
        ciroFuelTransactionsService.createFromVerification,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ status: PaymentVerificationStatus.ACCEPTED }),
      );
    });

    it('re-enqueues a transaction when completion is retried after acceptance', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.ACCEPTED, {
          calculatedTotalAmount: 89.82,
        }),
      );

      await expect(service.complete(verificationId, driverId)).resolves.toEqual(
        expect.objectContaining({ status: PaymentVerificationStatus.ACCEPTED }),
      );

      expect(
        ciroFuelTransactionsService.createFromVerification,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          status: PaymentVerificationStatus.ACCEPTED,
          carOwnerIdSnapshot: driverId,
        }),
      );
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });

    it('rejects mismatched unit price and total instead of accepting them', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
          unitPrice: 2.19,
          totalAmount: 89.83,
        }),
      );

      await service.complete(verificationId, driverId);

      expect(lastUpdate?.status).toBe(PaymentVerificationStatus.REJECTED);
      expect(lastUpdate?.rejectionReasons).toEqual([
        PaymentVerificationRejectionReason.UNIT_PRICE_MISMATCH,
        PaymentVerificationRejectionReason.TOTAL_AMOUNT_MISMATCH,
      ]);
      expect(
        ciroFuelTransactionsService.createFromVerification,
      ).not.toHaveBeenCalled();
    });

    it('rejects fuel not supported by the car or station and volume above tank capacity', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
          fuelType: FuelTypes.DIESEL,
          liters: 61,
          unitPrice: 1.15,
          totalAmount: 70.15,
          currentTankLevelLiters: 0,
        }),
      );

      await service.complete(verificationId, driverId);

      expect(lastUpdate?.status).toBe(PaymentVerificationStatus.REJECTED);
      expect(lastUpdate?.rejectionReasons).toEqual([
        PaymentVerificationRejectionReason.CAR_FUEL_TYPE_MISMATCH,
        PaymentVerificationRejectionReason.STATION_FUEL_TYPE_UNSUPPORTED,
        PaymentVerificationRejectionReason.FUEL_VOLUME_EXCEEDS_TANK_CAPACITY,
      ]);
    });

    it('decides on the start snapshots, not later car edits', async () => {
      carsService.findById.mockResolvedValue({
        ...car,
        fuelType: FuelTypes.DIESEL,
        tankCapacity: 20,
      });

      await service.complete(verificationId, driverId);

      expect(lastUpdate?.status).toBe(PaymentVerificationStatus.ACCEPTED);
    });

    describe('tank space (level before fueling, 5% of capacity slack)', () => {
      it('rejects more fuel than the free space plus the tolerance', async () => {
        // 60 - 30 + 3 = 33 liters allowed.
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
            currentTankLevelLiters: 30,
          }),
        );

        await service.complete(verificationId, driverId);

        expect(lastUpdate?.status).toBe(PaymentVerificationStatus.REJECTED);
        expect(lastUpdate?.rejectionReasons).toEqual([
          PaymentVerificationRejectionReason.FUEL_VOLUME_EXCEEDS_TANK_SPACE,
        ]);
      });

      it('accepts fuel exactly at the free space plus the tolerance', async () => {
        // 60 - 21.8 + 3 = 41.2 liters allowed.
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
            currentTankLevelLiters: 21.8,
          }),
        );

        await service.complete(verificationId, driverId);

        expect(lastUpdate?.status).toBe(PaymentVerificationStatus.ACCEPTED);
      });
    });

    it('expires the session when the car changed owner', async () => {
      carsService.findById.mockResolvedValue({
        ...car,
        owner: new Types.ObjectId(otherUserId),
        drivers: [new Types.ObjectId(driverId)],
      });

      await expect(service.complete(verificationId, driverId)).rejects.toThrow(
        new ConflictException(CAR_OWNER_CHANGED),
      );
      expect(lastUpdate).toEqual({
        status: PaymentVerificationStatus.EXPIRED,
      });
      expect(
        ciroFuelTransactionsService.createFromVerification,
      ).not.toHaveBeenCalled();
    });

    it('expires the session when the driver was removed from the car', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
          carOwnerIdSnapshot: otherUserId,
        }),
      );
      carsService.findById.mockResolvedValue({
        ...car,
        owner: new Types.ObjectId(otherUserId),
        drivers: [],
      });

      await expect(service.complete(verificationId, driverId)).rejects.toThrow(
        new ForbiddenException(DRIVER_NO_LONGER_ASSIGNED),
      );
      expect(lastUpdate).toEqual({
        status: PaymentVerificationStatus.EXPIRED,
      });
    });

    it('fails when the station was deleted', async () => {
      stationsService.findByIdUncached.mockResolvedValue(null);

      await expect(
        service.complete(verificationId, driverId),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });

    it('does not finalize before all workflow stages are complete', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );

      await expect(
        service.complete(verificationId, driverId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(fuelPricesService.getCurrentUncached).not.toHaveBeenCalled();
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });

    it('passes on the 503 when fuel prices are unavailable', async () => {
      fuelPricesService.getCurrentUncached.mockRejectedValue(
        new ServiceUnavailableException('Fuel prices are unavailable'),
      );

      await expect(
        service.complete(verificationId, driverId),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
    });
  });

  describe('getImage', () => {
    it('rejects an unknown image type', async () => {
      await expect(
        service.getImage(verificationId, driverId, 'toString'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('resolves the stored name inside the private upload directory', async () => {
      await expect(
        service.getImage(verificationId, driverId, 'pump'),
      ).resolves.toEqual({
        path: join(PAYMENT_VERIFICATION_UPLOAD_DIR, 'pump.jpg'),
        contentType: 'image/jpeg',
      });
      expect(repository.findByIdForParticipant).toHaveBeenCalledWith(
        verificationId,
        driverId,
      );
    });

    it('serves the car owner too, and nobody else', async () => {
      await expect(
        service.getImage(verificationId, otherUserId, 'dashboard-after'),
      ).resolves.toEqual(
        expect.objectContaining({
          path: join(PAYMENT_VERIFICATION_UPLOAD_DIR, 'after.jpg'),
        }),
      );

      repository.findByIdForParticipant.mockResolvedValue(null);
      await expect(
        service.getImage(verificationId, otherUserId, 'pump'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('lists the driver sessions through the repository', async () => {
    const page = { items: [], nextCursor: null };
    repository.findPageForDriver.mockResolvedValue(page);

    await expect(
      service.findPageForDriver(driverId, { limit: 5 }),
    ).resolves.toBe(page);
    expect(repository.findPageForDriver).toHaveBeenCalledWith(driverId, {
      limit: 5,
    });
  });

  describe('runMaintenance', () => {
    const row = (images: Partial<PaymentVerification>) => ({
      _id: new Types.ObjectId(),
      ...images,
    });

    it('expires idle sessions and undecided manual reviews everywhere', async () => {
      await service.runMaintenance();

      const [idleCutoff, now] = repository.expireAllStale.mock.calls[0] as [
        Date,
        Date,
      ];
      expect(idleCutoff.getTime()).toBeLessThan(now.getTime());
    });

    it('deletes old evidence files and clears the rows whose files are gone', async () => {
      const clean = row({
        carDashboardImageBefore: 'a.jpg',
        pumper_image: 'b.jpg',
      });
      const missing = row({ carDashboardImageAfter: 'gone.jpg' });
      const locked = row({ pumper_image: 'locked.jpg' });
      repository.findWithEvidenceToPurge.mockResolvedValue([
        clean,
        missing,
        locked,
      ]);
      const fsError = (code: string) =>
        Object.assign(new Error(code), { code });
      unlinkMock.mockImplementation((path: string) => {
        if (path.endsWith('gone.jpg')) return Promise.reject(fsError('ENOENT'));
        if (path.endsWith('locked.jpg'))
          return Promise.reject(fsError('EBUSY'));
        return Promise.resolve();
      });

      await service.runMaintenance();

      expect(repository.findWithEvidenceToPurge).toHaveBeenCalledWith(
        expect.any(Date),
        EVIDENCE_PURGE_BATCH,
      );
      expect(unlinkMock).toHaveBeenCalledWith(
        join(PAYMENT_VERIFICATION_UPLOAD_DIR, 'a.jpg'),
      );
      expect(unlinkMock).toHaveBeenCalledWith(
        join(PAYMENT_VERIFICATION_UPLOAD_DIR, 'b.jpg'),
      );
      // A file already gone counts as deleted; a failure keeps the row.
      expect(repository.markImagesDeleted).toHaveBeenCalledWith([
        clean._id,
        missing._id,
      ]);
    });
  });

  describe('manual verification', () => {
    const ownerId = otherUserId;
    const thirdUserId = '507f1f77bcf86cd799439016';
    const requested = { requestedAt: new Date('2026-01-01T10:00:00.000Z') };
    const ownersCar = {
      ...car,
      owner: new Types.ObjectId(ownerId),
      drivers: [new Types.ObjectId(driverId)],
    };
    const inFuture = () => new Date(Date.now() + 60_000);
    const pending = (changes: Partial<PaymentVerification> = {}) =>
      verification(PaymentVerificationStatus.MANUAL_REVIEW_PENDING, {
        carOwnerIdSnapshot: ownerId,
        manualReview: { ...requested, expiresAt: inFuture() },
        ...changes,
      });

    beforeEach(() => {
      carsService.findById.mockResolvedValue(ownersCar);
    });

    describe('requestManualReview', () => {
      it('switches an open session to manual mode', async () => {
        const manual = verification(
          PaymentVerificationStatus.PUMP_READING_CAPTURED,
          { manualReview: requested },
        );
        repository.markManualReviewRequested.mockResolvedValue(manual);

        await expect(
          service.requestManualReview(verificationId, driverId, {
            reason: 'Pump display is blurry',
          }),
        ).resolves.toBe(manual);
        expect(repository.markManualReviewRequested).toHaveBeenCalledWith(
          verificationId,
          driverId,
          'Pump display is blurry',
          expect.any(Date),
        );
      });

      it('returns the session unchanged when it is already manual', async () => {
        const manual = verification(
          PaymentVerificationStatus.PUMP_READING_CAPTURED,
          { manualReview: requested },
        );
        repository.markManualReviewRequested.mockResolvedValue(null);
        repository.findByIdForDriver.mockResolvedValue(manual);

        await expect(
          service.requestManualReview(verificationId, driverId, {}),
        ).resolves.toBe(manual);
      });

      it.each([
        [PaymentVerificationStatus.ACCEPTED, ConflictException],
        [PaymentVerificationStatus.REJECTED, ConflictException],
        [PaymentVerificationStatus.EXPIRED, GoneException],
      ])('refuses a %s session', async (status, error) => {
        repository.markManualReviewRequested.mockResolvedValue(null);
        repository.findByIdForDriver.mockResolvedValue(verification(status));

        await expect(
          service.requestManualReview(verificationId, driverId, {}),
        ).rejects.toBeInstanceOf(error);
      });
    });

    describe('uploads in manual mode', () => {
      it('accepts the pump photo without readings', async () => {
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING, {
            manualReview: requested,
          }),
        );

        await service.uploadPumpReading(verificationId, driverId, {}, file);

        expect(lastUpdate).toEqual({
          pumper_image: 'image.jpg',
          status: PaymentVerificationStatus.PUMP_READING_CAPTURED,
        });
      });

      it('requires every pump reading outside manual mode', async () => {
        await expect(
          service.uploadPumpReading(
            verificationId,
            driverId,
            { liters: 10 },
            file,
          ),
        ).rejects.toThrow(new BadRequestException(READINGS_REQUIRED));
        expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
        expect(unlinkMock).toHaveBeenCalledWith(file.path);
      });

      it('accepts the dashboard-after photo without the tank level', async () => {
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.PUMP_READING_CAPTURED, {
            manualReview: requested,
          }),
        );

        await service.uploadDashboardAfter(verificationId, driverId, {}, file);

        expect(lastUpdate).toEqual({
          carDashboardImageAfter: 'image.jpg',
          status: PaymentVerificationStatus.DASHBOARD_AFTER_FUELING,
        });
      });

      it('requires the tank level outside manual mode', async () => {
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
        );

        await expect(
          service.uploadDashboardAfter(verificationId, driverId, {}, file),
        ).rejects.toThrow(new BadRequestException(READINGS_REQUIRED));
      });
    });

    describe('complete in manual mode', () => {
      const manualAtLastStep = (changes: Partial<PaymentVerification> = {}) =>
        verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
          carOwnerIdSnapshot: ownerId,
          manualReview: requested,
          liters: undefined,
          unitPrice: undefined,
          totalAmount: undefined,
          currentTankLevelLiters: undefined,
          ...changes,
        });

      beforeEach(() => {
        repository.findByIdForDriver.mockResolvedValue(manualAtLastStep());
        repository.submitForManualReview.mockResolvedValue(pending());
      });

      it('hands the photos to the owner for 10 minutes and notifies them', async () => {
        await expect(
          service.complete(verificationId, driverId),
        ).resolves.toEqual(
          expect.objectContaining({
            status: PaymentVerificationStatus.MANUAL_REVIEW_PENDING,
          }),
        );

        const [id, driver, expiresAt] = repository.submitForManualReview.mock
          .calls[0] as [string, string, Date];
        expect([id, driver]).toEqual([verificationId, driverId]);
        const remaining = expiresAt.getTime() - Date.now();
        expect(remaining).toBeGreaterThan(
          CIRO_FUEL_MANUAL_REVIEW_TTL_MS - 5000,
        );
        expect(remaining).toBeLessThanOrEqual(CIRO_FUEL_MANUAL_REVIEW_TTL_MS);
        expect(pushService.sendToUser).toHaveBeenCalledWith(
          ownerId,
          expect.objectContaining({ type: PUSH_MANUAL_REVIEW_REQUESTED }),
        );
        // Nothing is checked or charged until the owner decides.
        expect(fuelPricesService.getCurrentUncached).not.toHaveBeenCalled();
        expect(repository.updateForDriverAtStatus).not.toHaveBeenCalled();
        expect(
          ciroFuelTransactionsService.createFromVerification,
        ).not.toHaveBeenCalled();
      });

      it('needs all three photos', async () => {
        repository.findByIdForDriver.mockResolvedValue(
          manualAtLastStep({ pumper_image: undefined }),
        );

        await expect(
          service.complete(verificationId, driverId),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(repository.submitForManualReview).not.toHaveBeenCalled();
      });

      it('expires the session when the car changed owner', async () => {
        carsService.findById.mockResolvedValue({
          ...ownersCar,
          owner: new Types.ObjectId(thirdUserId),
        });

        await expect(
          service.complete(verificationId, driverId),
        ).rejects.toThrow(new ConflictException(CAR_OWNER_CHANGED));
        expect(lastUpdate).toEqual({
          status: PaymentVerificationStatus.EXPIRED,
        });
        expect(pushService.sendToUser).not.toHaveBeenCalled();
      });

      it('returns a pending review unchanged when completion is retried', async () => {
        repository.findByIdForDriver.mockResolvedValue(pending());

        await expect(
          service.complete(verificationId, driverId),
        ).resolves.toEqual(
          expect.objectContaining({
            status: PaymentVerificationStatus.MANUAL_REVIEW_PENDING,
          }),
        );
        expect(repository.submitForManualReview).not.toHaveBeenCalled();
      });

      it('blocks the driver steps while the owner decides', async () => {
        repository.findByIdForDriver.mockResolvedValue(pending());

        await expect(
          service.assertStage(
            verificationId,
            driverId,
            PaymentVerificationStatus.DASHBOARD_AFTER_FUELING,
          ),
        ).rejects.toThrow(new ConflictException(AWAITING_OWNER_REVIEW));
      });
    });

    describe('owner decision', () => {
      beforeEach(() => {
        repository.findManualReviewForOwner.mockResolvedValue(pending());
        repository.decideManualReview.mockImplementation(
          (
            _id: string,
            _ownerId: string,
            _now: Date,
            decision: Partial<PaymentVerification>,
          ) =>
            Promise.resolve(
              verification(decision.status as PaymentVerificationStatus, {
                carOwnerIdSnapshot: ownerId,
              }),
            ),
        );
      });

      it('charges the liters the owner entered at the official price', async () => {
        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).resolves.toEqual(
          expect.objectContaining({
            status: PaymentVerificationStatus.ACCEPTED,
          }),
        );

        expect(repository.decideManualReview).toHaveBeenCalledWith(
          verificationId,
          ownerId,
          expect.any(Date),
          expect.objectContaining({
            status: PaymentVerificationStatus.ACCEPTED,
            fuelType: FuelTypes.GASOLINE_91,
            liters: 20,
            authoritativeUnitPrice: 2.18,
            calculatedTotalAmount: 43.6,
            rejectionReasons: [],
            'manualReview.decidedBy': ownerId,
            'manualReview.approvedLiters': 20,
          }),
        );
        expect(
          ciroFuelTransactionsService.createFromVerification,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            status: PaymentVerificationStatus.ACCEPTED,
          }),
        );
        expect(pushService.sendToUser).toHaveBeenCalledWith(
          driverId,
          expect.objectContaining({
            type: PUSH_MANUAL_REVIEW_DECIDED,
            data: expect.objectContaining({ decision: 'approved' }),
          }),
        );
      });

      it('refuses more liters than the tank holds', async () => {
        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 61 }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.decideManualReview).not.toHaveBeenCalled();
      });

      it('refuses a review whose 10 minutes are over', async () => {
        repository.findManualReviewForOwner.mockResolvedValue(
          pending({
            manualReview: { ...requested, expiresAt: new Date(Date.now() - 1) },
          }),
        );

        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).rejects.toThrow(new GoneException(MANUAL_REVIEW_EXPIRED));
        expect(repository.decideManualReview).not.toHaveBeenCalled();
      });

      it('refuses a review that is already decided', async () => {
        repository.findManualReviewForOwner.mockResolvedValue(
          verification(PaymentVerificationStatus.REJECTED, {
            carOwnerIdSnapshot: ownerId,
            manualReview: { ...requested, decidedAt: new Date() },
          }),
        );

        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).rejects.toThrow(new ConflictException(MANUAL_REVIEW_ALREADY_DECIDED));
      });

      it("returns 404 for a session that is not the caller's", async () => {
        repository.findManualReviewForOwner.mockResolvedValue(null);

        await expect(
          service.approveManualReview(verificationId, thirdUserId, {
            liters: 20,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('expires the review when the car changed owner', async () => {
        carsService.findById.mockResolvedValue({
          ...ownersCar,
          owner: new Types.ObjectId(thirdUserId),
        });

        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).rejects.toThrow(new ConflictException(CAR_OWNER_CHANGED));
        expect(repository.expireManualReview).toHaveBeenCalledWith(
          verificationId,
        );
        expect(repository.decideManualReview).not.toHaveBeenCalled();
      });

      it('finishes the handoff when an approval is retried', async () => {
        const approved = verification(PaymentVerificationStatus.ACCEPTED, {
          carOwnerIdSnapshot: ownerId,
          manualReview: { ...requested, decidedAt: new Date() },
        });
        repository.findManualReviewForOwner.mockResolvedValue(approved);

        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).resolves.toBe(approved);
        expect(
          ciroFuelTransactionsService.createFromVerification,
        ).toHaveBeenCalledWith(approved);
        expect(repository.decideManualReview).not.toHaveBeenCalled();
      });

      it('explains a decision that lost a race with the deadline', async () => {
        repository.decideManualReview.mockResolvedValue(null);
        repository.findManualReviewForOwner
          .mockResolvedValueOnce(pending())
          .mockResolvedValueOnce(
            verification(PaymentVerificationStatus.EXPIRED, {
              carOwnerIdSnapshot: ownerId,
              manualReview: requested,
            }),
          );

        await expect(
          service.approveManualReview(verificationId, ownerId, { liters: 20 }),
        ).rejects.toBeInstanceOf(GoneException);
        expect(
          ciroFuelTransactionsService.createFromVerification,
        ).not.toHaveBeenCalled();
      });

      it('rejects with the note and tells the driver', async () => {
        await expect(
          service.rejectManualReview(verificationId, ownerId, {
            note: 'This is not my car',
          }),
        ).resolves.toEqual(
          expect.objectContaining({
            status: PaymentVerificationStatus.REJECTED,
          }),
        );

        expect(repository.decideManualReview).toHaveBeenCalledWith(
          verificationId,
          ownerId,
          expect.any(Date),
          expect.objectContaining({
            status: PaymentVerificationStatus.REJECTED,
            rejectionReasons: [
              PaymentVerificationRejectionReason.MANUAL_REVIEW_REJECTED,
            ],
            'manualReview.note': 'This is not my car',
          }),
        );
        expect(
          ciroFuelTransactionsService.createFromVerification,
        ).not.toHaveBeenCalled();
        expect(pushService.sendToUser).toHaveBeenCalledWith(
          driverId,
          expect.objectContaining({
            data: expect.objectContaining({ decision: 'rejected' }),
          }),
        );
      });
    });

    it("lists the owner's open reviews through the repository", async () => {
      const page = { items: [], nextCursor: null };
      repository.findPendingReviewPageForOwner.mockResolvedValue(page);

      await expect(
        service.findPendingReviewsForOwner(ownerId, { limit: 5 }),
      ).resolves.toBe(page);
      expect(repository.findPendingReviewPageForOwner).toHaveBeenCalledWith(
        ownerId,
        { limit: 5 },
        expect.any(Date),
      );
    });
  });

  describe('readings and raw OCR (B-01)', () => {
    it('stores dashboard-before readings and the raw text', async () => {
      await service.uploadDashboardBefore(
        verificationId,
        driverId,
        { odometerKm: 152340, distanceToEmptyKm: 80, ocrRaw: 'ODO 152340' },
        file,
      );
      expect(lastUpdate).toMatchObject({
        odometerBeforeKm: 152340,
        distanceToEmptyBeforeKm: 80,
        ocrRawBefore: 'ODO 152340',
        status: PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING,
      });
    });

    it.each([
      ['ciro-fuel:car:04A2B3', '04a2b3', true],
      ['CIRO-FUEL:CAR:04a2b3', '04A2B3', true],
      ['04A2B3', '04A2B3', true],
      ['ciro-fuel:car:FFFFFF', '04A2B3', false],
    ])(
      'compares the QR %s with the tag %s -> %s',
      async (qr, nfcId, expected) => {
        carsService.findById.mockResolvedValue({ ...car, nfcId });
        repository.findByIdForDriver.mockResolvedValue(
          verification(PaymentVerificationStatus.NFC_SCANNED),
        );
        await service.uploadDashboardBefore(
          verificationId,
          driverId,
          { dashboardQrValue: qr },
          file,
        );
        expect(lastUpdate?.dashboardQrValue).toBe(qr);
        expect(lastUpdate?.dashboardQrMatchesCar).toBe(expected);
        expect(lastUpdate?.status).toBe(
          PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING,
        );
      },
    );

    it('never rejects on a QR mismatch', async () => {
      carsService.findById.mockResolvedValue({ ...car, nfcId: 'AAAA' });
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.NFC_SCANNED),
      );
      await expect(
        service.uploadDashboardBefore(
          verificationId,
          driverId,
          { dashboardQrValue: 'ciro-fuel:car:BBBB' },
          file,
        ),
      ).resolves.toBeDefined();
    });

    it('stores the pump raw text and the dashboard-after readings', async () => {
      await service.uploadPumpReading(
        verificationId,
        driverId,
        { ...pumpDto, ocrRaw: 'SALE 89.82' },
        file,
      );
      expect(lastUpdate?.ocrRawPump).toBe('SALE 89.82');

      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );
      await service.uploadDashboardAfter(
        verificationId,
        driverId,
        {
          currentTankLevelLiters: 45,
          odometerKm: 152342,
          distanceToEmptyKm: 610,
          ocrRaw: 'ODO 152342',
        },
        file,
      );
      expect(lastUpdate).toMatchObject({
        odometerAfterKm: 152342,
        distanceToEmptyAfterKm: 610,
        ocrRawAfter: 'ODO 152342',
      });
    });

    it('the response carries readings and never ocrRaw', async () => {
      const doc = verification(
        PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING,
        {
          odometerBeforeKm: 152340,
          distanceToEmptyBeforeKm: 80,
          dashboardQrValue: 'ciro-fuel:car:04A2',
          dashboardQrMatchesCar: true,
          ocrRawBefore: 'SECRET RAW',
          odometerAfterKm: 152342,
        },
      );
      const dto = await service.toResponse(doc);
      expect(dto.readings).toEqual({
        before: {
          odometerKm: 152340,
          distanceToEmptyKm: 80,
          dashboardQrValue: 'ciro-fuel:car:04A2',
          dashboardQrMatchesCar: true,
        },
        after: { odometerKm: 152342 },
      });
      expect(JSON.stringify(dto)).not.toContain('SECRET RAW');
    });
  });

  describe('session to transaction link (B-02)', () => {
    it('adds fuelTransaction once the session is accepted', async () => {
      ciroFuelTransactionsService.findByPaymentVerification.mockResolvedValue({
        _id: 'tx-1',
        status: 'failed',
        failureReason: 'insufficient_balance',
        amountPaid: 89.82,
      });
      const dto = await service.toResponse(
        verification(PaymentVerificationStatus.ACCEPTED),
      );
      expect(dto.fuelTransaction).toEqual({
        id: 'tx-1',
        status: 'failed',
        failureReason: 'insufficient_balance',
        amountPaid: 89.82,
      });
    });

    it('is absent before completion and does not query', async () => {
      const dto = await service.toResponse(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );
      expect(dto.fuelTransaction).toBeUndefined();
      expect(
        ciroFuelTransactionsService.findByPaymentVerification,
      ).not.toHaveBeenCalled();
    });

    it('failureReason is null when the transaction has none', async () => {
      ciroFuelTransactionsService.findByPaymentVerification.mockResolvedValue({
        _id: 'tx-2',
        status: 'pending',
        amountPaid: 1,
      });
      const dto = await service.toResponse(
        verification(PaymentVerificationStatus.ACCEPTED),
      );
      expect(dto.fuelTransaction?.failureReason).toBeNull();
    });
  });

  describe('cancel (B-14)', () => {
    const open = () =>
      verification(PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING);

    it("cancels the driver's open session", async () => {
      repository.findByIdForDriver.mockResolvedValue(open());
      repository.cancelOpenForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.CANCELED),
      );
      const result = await service.cancel(verificationId, driverId);
      expect(result.status).toBe(PaymentVerificationStatus.CANCELED);
      expect(repository.cancelOpenForDriver).toHaveBeenCalledWith(
        verificationId,
        driverId,
      );
    });

    it('is idempotent for an already canceled session', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.CANCELED),
      );
      const result = await service.cancel(verificationId, driverId);
      expect(result.status).toBe(PaymentVerificationStatus.CANCELED);
      expect(repository.cancelOpenForDriver).not.toHaveBeenCalled();
    });

    it.each([
      PaymentVerificationStatus.ACCEPTED,
      PaymentVerificationStatus.REJECTED,
    ])('answers 409 SESSION_COMPLETE for %s', async (status) => {
      repository.findByIdForDriver.mockResolvedValue(verification(status));
      repository.cancelOpenForDriver.mockResolvedValue(null);
      await expect(
        service.cancel(verificationId, driverId),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'FUEL_SESSION_COMPLETE' }),
      });
    });

    it('answers 410 for an expired session', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.EXPIRED),
      );
      repository.cancelOpenForDriver.mockResolvedValue(null);
      await expect(
        service.cancel(verificationId, driverId),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'FUEL_SESSION_EXPIRED' }),
      });
    });

    it("answers 404 for someone else's session", async () => {
      repository.findByIdForDriver.mockResolvedValue(null);
      await expect(
        service.cancel(verificationId, driverId),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.cancelOpenForDriver).not.toHaveBeenCalled();
    });
  });

  describe('owner wallet covers a full tank (B-15)', () => {
    // 60 L × 2.18 = 130.80 SAR = 13,080 halalas.
    const started = () => verification(PaymentVerificationStatus.NFC_SCANNED);

    it('is true when the balance covers it, and never returns the balance', async () => {
      walletService.findUserWallet.mockResolvedValue({
        balanceHalalas: 13_080,
      });
      const dto = await service.toStartResponse(started());
      expect(dto.ownerWalletCoversFullTank).toBe(true);
      expect(JSON.stringify(dto)).not.toContain('13080');
      expect(JSON.stringify(dto)).not.toContain('balance');
    });

    it('is false when it falls one halala short', async () => {
      walletService.findUserWallet.mockResolvedValue({
        balanceHalalas: 13_079,
      });
      const dto = await service.toStartResponse(started());
      expect(dto.ownerWalletCoversFullTank).toBe(false);
    });

    it('is false when the owner has no wallet yet', async () => {
      walletService.findUserWallet.mockResolvedValue(null);
      const dto = await service.toStartResponse(started());
      expect(dto.ownerWalletCoversFullTank).toBe(false);
    });

    it('is left out when prices are unavailable', async () => {
      fuelPricesService.getCurrent.mockResolvedValue(null);
      const dto = await service.toStartResponse(started());
      expect(dto).not.toHaveProperty('ownerWalletCoversFullTank');
    });

    it('is left out when the wallet lookup fails', async () => {
      walletService.findUserWallet.mockRejectedValue(new Error('down'));
      const dto = await service.toStartResponse(started());
      expect(dto).not.toHaveProperty('ownerWalletCoversFullTank');
    });

    it('is not on other responses', async () => {
      const dto = await service.toResponse(started());
      expect(dto).not.toHaveProperty('ownerWalletCoversFullTank');
    });
  });

  describe('rejection push (B-11)', () => {
    it('tells the owner when a session is rejected', async () => {
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.DASHBOARD_AFTER_FUELING, {
          fuelType: FuelTypes.DIESEL,
          unitPrice: 1.15,
          totalAmount: 47.38,
        }),
      );
      await service.complete(verificationId, driverId);
      expect(notifications.sessionRejected).toHaveBeenCalledTimes(1);
    });

    it('does not push for an accepted session', async () => {
      await service.complete(verificationId, driverId);
      expect(notifications.sessionRejected).not.toHaveBeenCalled();
    });
  });

  describe('my open session (B-13)', () => {
    it('asks the repository with the TTL cutoff', async () => {
      const open = verification(
        PaymentVerificationStatus.PUMP_READING_CAPTURED,
      );
      repository.findActiveForDriver.mockResolvedValue(open);
      await expect(service.findActiveForDriver(driverId)).resolves.toBe(open);
      const [, cutoff] = repository.findActiveForDriver.mock.calls[0] as [
        string,
        Date,
      ];
      expect(cutoff.getTime()).toBeLessThan(Date.now());
    });

    it('returns null when nothing is open', async () => {
      await expect(service.findActiveForDriver(driverId)).resolves.toBeNull();
    });
  });

  describe('stable error codes (B-09)', () => {
    const codeOf = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        return (e as { getResponse: () => { error?: string } }).getResponse()
          .error;
      }
      return undefined;
    };

    it('start: not the car driver', async () => {
      carsService.findActiveByNfcId.mockResolvedValue({
        ...car,
        owner: new Types.ObjectId('507f1f77bcf86cd799439015'),
      });
      expect(await codeOf(service.start(driverId, startDto))).toBe(
        'FUEL_NOT_CAR_DRIVER',
      );
    });

    it('start: car incomplete', async () => {
      carsService.findActiveByNfcId.mockResolvedValue({
        ...car,
        fuelType: undefined,
      });
      expect(await codeOf(service.start(driverId, startDto))).toBe(
        'FUEL_CAR_INCOMPLETE',
      );
      carsService.findActiveByNfcId.mockResolvedValue({
        ...car,
        tankCapacity: 0,
      });
      expect(await codeOf(service.start(driverId, startDto))).toBe(
        'FUEL_CAR_INCOMPLETE',
      );
    });

    it('start: car already has an open session', async () => {
      repository.create.mockRejectedValue({ code: 11000 });
      expect(await codeOf(service.start(driverId, startDto))).toBe(
        'FUEL_CAR_SESSION_ACTIVE',
      );
    });

    it('steps: not found, expired, out of order, complete', async () => {
      repository.findByIdForDriver.mockResolvedValue(null);
      expect(await codeOf(service.get(verificationId, driverId))).toBe(
        'FUEL_NOT_FOUND',
      );
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.EXPIRED),
      );
      expect(
        await codeOf(
          service.assertStage(
            verificationId,
            driverId,
            PaymentVerificationStatus.NFC_SCANNED,
          ),
        ),
      ).toBe('FUEL_SESSION_EXPIRED');
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );
      expect(
        await codeOf(
          service.assertStage(
            verificationId,
            driverId,
            PaymentVerificationStatus.NFC_SCANNED,
          ),
        ),
      ).toBe('FUEL_STEP_OUT_OF_ORDER');
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.REJECTED),
      );
      expect(
        await codeOf(
          service.assertStage(
            verificationId,
            driverId,
            PaymentVerificationStatus.NFC_SCANNED,
          ),
        ),
      ).toBe('FUEL_SESSION_COMPLETE');
    });

    it('missing image and tank level too high', async () => {
      expect(
        await codeOf(
          service.uploadDashboardBefore(verificationId, driverId, {}),
        ),
      ).toBe('FUEL_IMAGE_INVALID');
      repository.findByIdForDriver.mockResolvedValue(
        verification(PaymentVerificationStatus.PUMP_READING_CAPTURED),
      );
      expect(
        await codeOf(
          service.uploadDashboardAfter(
            verificationId,
            driverId,
            { currentTankLevelLiters: 61 },
            file,
          ),
        ),
      ).toBe('FUEL_TANK_LEVEL_TOO_HIGH');
    });

    it('complete: no price for the fuel type', async () => {
      fuelPricesService.getCurrentUncached.mockResolvedValue({});
      expect(await codeOf(service.complete(verificationId, driverId))).toBe(
        'FUEL_PRICES_UNAVAILABLE',
      );
    });
  });

  describe('owner read access (B-16)', () => {
    const codeOf = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        return (e as { getResponse: () => { error?: string } }).getResponse()
          .error;
      }
      return undefined;
    };

    it('the driver or the car owner can read the session', async () => {
      const v = verification(PaymentVerificationStatus.ACCEPTED);
      repository.findByIdForParticipant.mockResolvedValue(v);
      await expect(
        service.getForDriverOrOwner(verificationId, 'owner-id'),
      ).resolves.toBe(v);
      expect(repository.findByIdForParticipant).toHaveBeenCalledWith(
        verificationId,
        'owner-id',
      );
    });

    it('anyone else gets 404', async () => {
      repository.findByIdForParticipant.mockResolvedValue(null);
      expect(
        await codeOf(service.getForDriverOrOwner(verificationId, 'stranger')),
      ).toBe('FUEL_NOT_FOUND');
    });

    it('writes still need the driver: get() ignores the owner', async () => {
      repository.findByIdForDriver.mockResolvedValue(null);
      expect(await codeOf(service.get(verificationId, 'owner-id'))).toBe(
        'FUEL_NOT_FOUND',
      );
      expect(repository.findByIdForParticipant).not.toHaveBeenCalled();
    });
  });
});
