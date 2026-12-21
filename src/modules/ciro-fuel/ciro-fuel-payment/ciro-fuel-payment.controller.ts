import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CreateCiroFuelPaymentDto } from './dto/create-ciro-fuel-payment.dto';
import { CiroFuelPaymentService } from './ciro-fuel-payment.service';

interface AuthedRequest {
  user: { userId: string };
}

interface RawWebhookRequest extends ExpressRequest {
  body: string | Buffer;
  rawBody?: Buffer;
}

@Controller('ciro-fuel-payment')
export class CiroFuelPaymentController {
  constructor(
    private readonly ciroFuelPaymentService: CiroFuelPaymentService,
  ) {}

  @Post('checkout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  createCheckout(
    @Request() req: AuthedRequest,
    @IdempotencyKey() idempotencyKey: string,
    @Body() dto: CreateCiroFuelPaymentDto,
  ) {
    return this.ciroFuelPaymentService.createCheckout(
      req.user.userId,
      idempotencyKey,
      dto,
    );
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  getPayment(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.ciroFuelPaymentService.getPayment(req.user.userId, id);
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  handleWebhook(
    @Request() req: RawWebhookRequest,
    @Headers('x-edfapay-signature') signature?: string,
  ) {
    const rawBody =
      req.rawBody ??
      (Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === 'string'
          ? Buffer.from(req.body, 'utf8')
          : null);
    if (!rawBody) {
      throw new BadRequestException(
        'EdfaPay webhook body must be received as raw text',
      );
    }
    return this.ciroFuelPaymentService.handleWebhook(rawBody, signature);
  }
}
