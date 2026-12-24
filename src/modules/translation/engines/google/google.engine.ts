import { Inject, Injectable } from '@nestjs/common';
import type { v1 } from '@google-cloud/speech';
import { GOOGLE_SPEECH_CLIENT } from '../../providers/google-speech.provider';
import { TranslationService } from '../../services/translation.service';
import { TRANSLATION_CONFIG } from '../../translation.config';
import type { TranslationConfig } from '../../translation.config';
import type {
  EngineCallbacks,
  EngineOptions,
  EngineSession,
  TranslationEngine,
} from '../translation-engine';
import { CaptionRecognizer } from './caption-recognizer';
import { ContinuousRecognizer } from './continuous-recognizer';
import { chosenSpeechCode, GoogleSession } from './google-session';
import { GoogleVoiceService } from './google-voice.service';

/** Speech-to-Text, Google Translate and Text-to-Speech, one after the other. */
@Injectable()
export class GoogleEngine implements TranslationEngine {
  readonly name = 'google';

  constructor(
    @Inject(GOOGLE_SPEECH_CLIENT)
    private readonly speechClient: v1.SpeechClient,
    @Inject(TRANSLATION_CONFIG) private readonly config: TranslationConfig,
    private readonly translation: TranslationService,
    private readonly voice: GoogleVoiceService,
  ) {}

  /** `async`, so a language without a speech code rejects instead of throwing. */
  // eslint-disable-next-line @typescript-eslint/require-await
  async open(
    options: EngineOptions,
    on: EngineCallbacks,
  ): Promise<EngineSession> {
    const { model } = options;
    if (model.engine !== 'google') {
      throw new Error(`${model.name} does not run on the google engine`);
    }
    const language = chosenSpeechCode(options);
    return new GoogleSession(
      model,
      options,
      on,
      this.translation,
      this.voice,
      (callbacks) =>
        language || options.wantAudio
          ? new ContinuousRecognizer(
              this.speechClient,
              this.config,
              language,
              callbacks,
            )
          : new CaptionRecognizer(this.speechClient, this.config, callbacks),
    );
  }
}
