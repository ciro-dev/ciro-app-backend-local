import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import type { v1 } from '@google-cloud/speech';
import { AiServiceChecks } from '../../ai-services/ai-service-checks.service';
import { GOOGLE_SPEECH_CLIENT } from '../providers/google-speech.provider';
import { TranslationService } from '../services/translation.service';
import { GoogleVoiceService } from './google/google-voice.service';
import { modelOption, type ModelOption } from './model-options';
import { isAudible, PcmChunker, to16k } from './pcm';
import { TranslationEngines } from './translation-engines';

const SAMPLE_TEXT = 'Good morning. The meeting starts at nine.';
const SAMPLE_LANGUAGE = 'en';
const TARGET_LANGUAGE = 'ar';

/**
 * The live check behind the admin routes: every model of an option gets one
 * small request, with the backend's own credentials. A failure keeps Google's
 * own message, such as a missing permission.
 */
@Injectable()
export class EngineChecks implements OnModuleInit {
  constructor(
    private readonly checks: AiServiceChecks,
    private readonly engines: TranslationEngines,
    private readonly voice: GoogleVoiceService,
    private readonly translation: TranslationService,
    @Inject(GOOGLE_SPEECH_CLIENT)
    private readonly speechClient: v1.SpeechClient,
  ) {}

  onModuleInit(): void {
    this.checks.register(
      ['call_captions', 'call_voice', 'talk_translate'],
      (option) => this.check(modelOption(option)),
    );
  }

  private async check(model: ModelOption): Promise<void> {
    const speech = await step('Text-to-Speech', () =>
      this.voice.synthesize(
        SAMPLE_TEXT,
        SAMPLE_LANGUAGE,
        model.engine === 'google' ? model.voice : 'wavenet',
      ),
    );
    if (model.engine === 'gemini') {
      await step('Gemini', () => this.checkGemini(model, speech));
      return;
    }
    await Promise.all([
      step('Speech-to-Text', async () => {
        const [response] = await this.speechClient.recognize({
          config: {
            encoding: 'LINEAR16',
            sampleRateHertz: 24000,
            languageCode: 'en-US',
          },
          audio: { content: speech },
        });
        if (!response.results?.length) throw new Error('It heard nothing');
      }),
      step('Translation', () =>
        this.translation.translate(
          SAMPLE_TEXT,
          TARGET_LANGUAGE,
          SAMPLE_LANGUAGE,
          model.translation,
        ),
      ),
    ]);
  }

  private async checkGemini(
    model: ModelOption,
    speech24k: Buffer,
  ): Promise<void> {
    let hasText = false;
    let hasAudio = false;
    let error: string | undefined;
    const session = await this.engines.for(model).open(
      { model, sourceLanguage: SAMPLE_LANGUAGE, wantAudio: true },
      {
        onSourceText: () => undefined,
        onTranslatedText: () => (hasText = true),
        onAudio: (_target, pcm24k) => (hasAudio ||= isAudible(pcm24k)),
        onError: (reason) => (error = reason),
      },
    );
    try {
      await session.addTarget(TARGET_LANGUAGE);
      for (const chunk of new PcmChunker(3200).push(to16k(speech24k))) {
        session.sendAudio(chunk);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await session.endInput();
    } finally {
      await session.close();
    }
    if (error) throw new Error(`The session ended: ${error}`);
    if (!hasText || !hasAudio) {
      throw new Error(`It returned no ${hasText ? 'audio' : 'text'}`);
    }
  }
}

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`);
  }
}
