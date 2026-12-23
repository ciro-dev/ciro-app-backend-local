import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Request,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { createReadStream } from 'fs';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CreatePaymentVerificationDto } from './dto/create-payment-verification.dto';
import { CreatePumpReadingDto } from './dto/create-pump-reading.dto';
import { CreateDashboardAfterDto } from './dto/create-dashboard-after.dto';
import { CreateDashboardBeforeDto } from './dto/create-dashboard-before.dto';
import {
  ApproveManualReviewDto,
  RejectManualReviewDto,
  RequestManualReviewDto,
} from './dto/manual-review.dto';
import { PaymentVerificationStatus } from './enum/payment-verification-status.enum';
import {
  PaymentVerificationStageGuard,
  RequiresStatus,
} from './guards/payment-verification-stage.guard';
import { UploadCleanupInterceptor } from './interceptors/upload-cleanup.interceptor';
import {
  IMAGE_EXTENSIONS,
  MAX_IMAGE_BYTES,
  PAYMENT_VERIFICATION_UPLOAD_DIR,
} from './consts/payment-verification.constants';
import { PaymentVerificationsService } from './payment-verifications.service';
import { FuelErrorCode, fuelException } from '../fuel-error-codes';
import { PaymentVerificationMapper } from './mapper/payment-verification.mapper';
import type { AuthedRequest } from '../common/authed-request';
import { CursorQueryDto, mapPage } from '../common/pagination';
import { ParseObjectIdPipe } from '../pipes/parse-object-id.pipe';

const PAYMENT_VERIFICATION_IMAGE_INTERCEPTOR = FileInterceptor('file', {
  storage: diskStorage({
    // PaymentVerificationsService creates the directory at boot.
    destination: (_req, _file, cb) => {
      cb(null, PAYMENT_VERIFICATION_UPLOAD_DIR);
    },
    // fileFilter has already rejected unsupported types by this point.
    filename: (_req, file, cb) => {
      cb(null, `${randomUUID()}${IMAGE_EXTENSIONS[file.mimetype]}`);
    },
  }),
  limits: { files: 1, fields: 10, fileSize: MAX_IMAGE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (Object.hasOwn(IMAGE_EXTENSIONS, file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        fuelException(
          BadRequestException,
          FuelErrorCode.IMAGE_INVALID,
          `Unsupported image type: ${file.mimetype}`,
        ),
        false,
      );
    }
  },
});

@UseGuards(JwtAuthGuard)
@Controller('payment-verification')
export class PaymentVerificationsController {
  constructor(
    private readonly paymentVerificationsService: PaymentVerificationsService,
  ) {}

  @Post()
  async start(
    @Request() req: AuthedRequest,
    @Body() dto: CreatePaymentVerificationDto,
  ) {
    return this.paymentVerificationsService
      .start(req.user.userId, dto)
      .then((v) => this.paymentVerificationsService.toStartResponse(v));
  }

  // Declared before ':id' so "active" is not read as an id (B-13).
  @Get('active')
  async getActive(@Request() req: AuthedRequest) {
    const verification =
      await this.paymentVerificationsService.findActiveForDriver(
        req.user.userId,
      );
    return verification
      ? this.paymentVerificationsService.toResponse(verification)
      : null;
  }

  /** The caller's verifications as a driver, newest first. */
  @Get('me')
  async findMine(
    @Request() req: AuthedRequest,
    @Query() query: CursorQueryDto,
  ) {
    const page = await this.paymentVerificationsService.findPageForDriver(
      req.user.userId,
      query,
    );
    return mapPage(page, (verification) =>
      PaymentVerificationMapper.toResponseDto(verification),
    );
  }

  /** Car owner: manual reviews still waiting for a decision, newest first. */
  @Get('owner/reviews')
  async findOwnerReviews(
    @Request() req: AuthedRequest,
    @Query() query: CursorQueryDto,
  ) {
    const page =
      await this.paymentVerificationsService.findPendingReviewsForOwner(
        req.user.userId,
        query,
      );
    return mapPage(page, (verification) =>
      PaymentVerificationMapper.toResponseDto(verification),
    );
  }

  /** Car owner: one manual-verification session, pending or decided. */
  @Get('owner/reviews/:id')
  async getOwnerReview(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.paymentVerificationsService
      .getReviewForOwner(id, req.user.userId)
      .then((verification) =>
        PaymentVerificationMapper.toResponseDto(verification),
      );
  }

  @Get(':id')
  async get(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    // B-16: the driver or the car's owner at the time of the session.
    const verification =
      await this.paymentVerificationsService.getForDriverOrOwner(
        id,
        req.user.userId,
      );
    return this.paymentVerificationsService.toResponse(verification);
  }

  @Get(':id/images/:type')
  async getImage(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('type') type: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { path, contentType } =
      await this.paymentVerificationsService.getImage(
        id,
        req.user.userId,
        type,
      );
    res.set({
      'Content-Type': contentType,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return new StreamableFile(createReadStream(path));
  }

  // The guard runs before the interceptors, so nothing is written to disk for
  // sessions that are not the caller's, out of order, or expired.
  // UploadCleanupInterceptor is listed first so it wraps FileInterceptor and
  // removes the saved file if validation or the service fails afterwards.
  @Post(':id/dashboard-before')
  @HttpCode(HttpStatus.OK)
  @RequiresStatus(PaymentVerificationStatus.NFC_SCANNED)
  @UseGuards(PaymentVerificationStageGuard)
  @UseInterceptors(
    UploadCleanupInterceptor,
    PAYMENT_VERIFICATION_IMAGE_INTERCEPTOR,
  )
  async uploadDashboardBefore(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: CreateDashboardBeforeDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.paymentVerificationsService
      .uploadDashboardBefore(id, req.user.userId, dto, file)
      .then((v) => this.paymentVerificationsService.toResponse(v));
  }

  @Post(':id/pump-reading')
  @HttpCode(HttpStatus.OK)
  @RequiresStatus(PaymentVerificationStatus.DASHBOARD_BEFORE_FUELING)
  @UseGuards(PaymentVerificationStageGuard)
  @UseInterceptors(
    UploadCleanupInterceptor,
    PAYMENT_VERIFICATION_IMAGE_INTERCEPTOR,
  )
  async uploadPumpReading(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: CreatePumpReadingDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.paymentVerificationsService
      .uploadPumpReading(id, req.user.userId, dto, file)
      .then((v) => this.paymentVerificationsService.toResponse(v));
  }

  @Post(':id/dashboard-after')
  @HttpCode(HttpStatus.OK)
  @RequiresStatus(PaymentVerificationStatus.PUMP_READING_CAPTURED)
  @UseGuards(PaymentVerificationStageGuard)
  @UseInterceptors(
    UploadCleanupInterceptor,
    PAYMENT_VERIFICATION_IMAGE_INTERCEPTOR,
  )
  async uploadDashboardAfter(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: CreateDashboardAfterDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.paymentVerificationsService
      .uploadDashboardAfter(id, req.user.userId, dto, file)
      .then((v) => this.paymentVerificationsService.toResponse(v));
  }

  // B-14: the driver abandons an open session.
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.paymentVerificationsService
      .cancel(id, req.user.userId)
      .then((v) => this.paymentVerificationsService.toResponse(v));
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  async complete(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.paymentVerificationsService
      .complete(id, req.user.userId)
      .then((v) => this.paymentVerificationsService.toResponse(v));
  }

  /**
   * Driver: the readings cannot be taken from the photos. The remaining photo
   * steps take photos without readings; `complete` sends them to the owner.
   * No stage guard: any driver step is allowed, checked atomically.
   */
  @Post(':id/manual-review')
  @HttpCode(HttpStatus.OK)
  async requestManualReview(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: RequestManualReviewDto,
  ) {
    return this.paymentVerificationsService
      .requestManualReview(id, req.user.userId, dto)
      .then((verification) =>
        PaymentVerificationMapper.toResponseDto(verification),
      );
  }

  /** Car owner: approve with the liters read from the pump photo. */
  @Post(':id/manual-review/approve')
  @HttpCode(HttpStatus.OK)
  async approveManualReview(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: ApproveManualReviewDto,
  ) {
    return this.paymentVerificationsService
      .approveManualReview(id, req.user.userId, dto)
      .then((verification) =>
        PaymentVerificationMapper.toResponseDto(verification),
      );
  }

  /** Car owner: reject; nothing is charged. */
  @Post(':id/manual-review/reject')
  @HttpCode(HttpStatus.OK)
  async rejectManualReview(
    @Request() req: AuthedRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: RejectManualReviewDto,
  ) {
    return this.paymentVerificationsService
      .rejectManualReview(id, req.user.userId, dto)
      .then((verification) =>
        PaymentVerificationMapper.toResponseDto(verification),
      );
  }
}
