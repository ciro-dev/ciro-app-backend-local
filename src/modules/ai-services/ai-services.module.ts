import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersModule } from '../users/users.module';
import { AiServiceChecks } from './ai-service-checks.service';
import { AiServiceRouter } from './ai-service-router.service';
import { AiServicesAdminService } from './ai-services-admin.service';
import { AiServicesController } from './ai-services.controller';
import { AiServicesRepository } from './ai-services.repository';
import {
  AiServiceConfig,
  AiServiceConfigSchema,
} from './schemas/ai-service-config.schema';
import {
  AiServiceConfigHistory,
  AiServiceConfigHistorySchema,
} from './schemas/ai-service-config-history.schema';

/**
 * Chooses the provider behind each AI service. A module that owns a service
 * asks {@link AiServiceRouter} when a session starts, and registers a live
 * check in {@link AiServiceChecks}.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AiServiceConfig.name, schema: AiServiceConfigSchema },
      {
        name: AiServiceConfigHistory.name,
        schema: AiServiceConfigHistorySchema,
      },
    ]),
    UsersModule,
  ],
  controllers: [AiServicesController],
  providers: [
    AiServicesRepository,
    AiServiceRouter,
    AiServiceChecks,
    AiServicesAdminService,
  ],
  exports: [AiServiceRouter, AiServiceChecks],
})
export class AiServicesModule {}
