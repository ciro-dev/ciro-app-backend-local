import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../../../common/guards/super-admin.guard';
import type { AuthedRequest } from '../../../common/types/authed-request';
import { ParseObjectIdPipe } from '../../ciro-fuel/pipes/parse-object-id.pipe';
import { ServiceProductsService } from '../service-products.service';
import {
  CreateProductDto,
  ListProductsQueryDto,
  ProductHistoryQueryDto,
  UpdateProductDto,
} from './products-admin.dto';

/**
 * [SUPER ADMIN] The packages each service sells, and their prices
 * (Payment task 6). The shared admin key does not open these routes.
 */
@Controller('admin/products')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
export class ProductsAdminController {
  constructor(private readonly products: ServiceProductsService) {}

  /** Every product of the service, the ones turned off included. */
  @Get()
  async list(@Query() query: ListProductsQueryDto) {
    return { items: await this.products.list(query.service) };
  }

  @Post()
  create(@Body() dto: CreateProductDto, @Req() req: AuthedRequest) {
    return this.products.create(dto, req.user.userId);
  }

  /** A new price reaches new purchases only. */
  @Patch(':id')
  update(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UpdateProductDto,
    @Req() req: AuthedRequest,
  ) {
    return this.products.update(id, dto, req.user.userId);
  }

  /** Newest first. */
  @Get(':id/history')
  async history(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query() query: ProductHistoryQueryDto,
  ) {
    return { items: await this.products.history(id, query.limit ?? 50) };
  }
}
