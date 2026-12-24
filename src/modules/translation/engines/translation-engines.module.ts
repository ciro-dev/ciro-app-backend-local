import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AiServicesModule } from '../../ai-services/ai-services.module';
import { googleGenAiClientProvider } from '../providers/google-genai.provider';
import { googleSpeechClientProvider } from '../providers/google-speech.provider';
import { googleTextToSpeechClientProvider } from '../providers/google-text-to-speech.provider';
import { googleTranslateClientProvider } from '../providers/google-translate.provider';
import { TranslationService } from '../services/translation.service';
import {
  TRANSLATION_CONFIG,
  translationConfigFactory,
} from '../translation.config';
import { EngineChecks } from './engine-checks.service';
import { GeminiEngine } from './gemini/gemini.engine';
import { GoogleVoiceService } from './google/google-voice.service';
import { GoogleEngine } from './google/google.engine';
import { TranslationEngines } from './translation-engines';

/** The translation models. Nothing here knows about calls, sockets or credits. */
@Module({
  imports: [ConfigModule, AiServicesModule],
  providers: [
    TranslationEngines,
    GoogleEngine,
    GeminiEngine,
    GoogleVoiceService,
    TranslationService,
    EngineChecks,
    googleSpeechClientProvider,
    googleTranslateClientProvider,
    googleTextToSpeechClientProvider,
    googleGenAiClientProvider,
    {
      provide: TRANSLATION_CONFIG,
      useFactory: translationConfigFactory,
      inject: [ConfigService],
    },
  ],
  exports: [TranslationEngines, TRANSLATION_CONFIG],
})
export class TranslationEnginesModule {}
