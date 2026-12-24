import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IdempotencyKey } from '../../common/decorators/idempotency-key.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { AuthedRequest } from '../../common/types/authed-request';
import {
  ListPackagesQueryDto,
  PurchaseMinutesDto,
} from './dto/purchase-minutes.dto';
import {
  TranslationPackagesService,
  type MinutesPackage,
  type MinutesPurchase,
} from './services/translation-packages.service';

/** Buying translation minutes (Task 10). */
@Controller('translation')
@UseGuards(JwtAuthGuard)
export class TranslationPackagesController {
  constructor(private readonly packages: TranslationPackagesService) {}

  @Get('packages')
  list(@Query() { platform }: ListPackagesQueryDto): Promise<MinutesPackage[]> {
    return this.packages.list(platform);
  }

  /**
   * The same `Idempotency-Key` answers with the first payment, even when the
   * price of the package changed in between. A new key with an old price
   * answers `price_changed`.
   */
  @Post('purchases')
  @HttpCode(HttpStatus.OK)
  purchase(
    @Req() req: AuthedRequest,
    @IdempotencyKey() idempotencyKey: string,
    @Body() dto: PurchaseMinutesDto,
    @Ip() payerIp?: string,
  ): Promise<MinutesPurchase> {
    return this.packages.purchase(
      req.user.userId,
      dto,
      idempotencyKey,
      payerIp,
    );
  }
}
