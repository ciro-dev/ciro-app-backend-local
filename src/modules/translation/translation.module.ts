import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AiServicesModule } from '../ai-services/ai-services.module';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { PaymentsModule } from '../payments/payments.module';
import { UsersModule } from '../users/users.module';
import { WalletModule } from '../wallet/wallet.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { TranslationEnginesModule } from './engines/translation-engines.module';
import { TranslationGateway } from './translation.gateway';
import { TranslationController } from './translation.controller';
import { TranslationAdminController } from './translation-admin.controller';
import { TranslationPackagesController } from './translation-packages.controller';
import { VoiceTranslateGateway } from './voice-translate.gateway';
import { TranslationStateService } from './services/translation-state.service';
import { CaptionDispatchService } from './services/caption-dispatch.service';
import { SpeakerAudioService } from './services/speaker-audio.service';
import { TranslationManagerService } from './services/translation-manager.service';
import { TranslationCreditsService } from './services/translation-credits.service';
import { TranslationMinutesHandler } from './services/translation-minutes.handler';
import { TranslationPackagesService } from './services/translation-packages.service';
import { BillingTickerService } from './services/billing-ticker.service';
import { VoicePublisherService } from './services/voice-publisher.service';
import { VoiceTranslateService } from './services/voice-translate.service';
import {
  TranslationUsage,
  TranslationUsageSchema,
} from './schemas/translation-usage.schema';
import { TranslationUsageRepository } from './repositories/translation-usage.repository';
import { LiveKitRtcProvider } from './providers/livekit-rtc.provider';

/**
 * Translation in calls (specs/001-realtime-call-translation), and talk and
 * translate. Both get their models from {@link TranslationEnginesModule}.
 *
 * v1 pinned-worker stance (T015a, analysis A1): see {@link TranslationGateway}
 * for the full rationale. `TRANSLATION_CONFIG.workerRole` identifies this
 * instance's role; pipeline ownership is arbitrated via Redis
 * (`xlation:owner:{room}:{speaker}`, see translation-state.service.ts).
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: TranslationUsage.name, schema: TranslationUsageSchema },
    ]),
    AuthModule,
    ChatModule,
    UsersModule,
    SubscriptionsModule,
    PaymentsModule,
    WalletModule,
    AiServicesModule,
    TranslationEnginesModule,
  ],
  controllers: [
    TranslationController,
    TranslationAdminController,
    TranslationPackagesController,
  ],
  providers: [
    TranslationGateway,
    VoiceTranslateGateway,
    TranslationStateService,
    CaptionDispatchService,
    SpeakerAudioService,
    VoicePublisherService,
    TranslationManagerService,
    VoiceTranslateService,
    TranslationCreditsService,
    TranslationPackagesService,
    TranslationMinutesHandler,
    BillingTickerService,
    TranslationUsageRepository,
    LiveKitRtcProvider,
  ],
})
export class TranslationModule {}
