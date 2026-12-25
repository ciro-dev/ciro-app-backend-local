import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { OpsAlertModule } from '../../common/ops-alert/ops-alert.module';
import { RedisModule } from '../redis/redis.module';
import { ReportsService } from './reports.service';
import { Report, ReportSchema } from './schemas/report.schema';

/**
 * Only stores the reports. Apart from ModerationModule, because ReelsModule
 * reports too, and ModerationModule needs ReelsModule.
 */
@Module({
  imports: [
    MongooseModule.forFeature([{ name: Report.name, schema: ReportSchema }]),
    OpsAlertModule,
    RedisModule,
  ],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
