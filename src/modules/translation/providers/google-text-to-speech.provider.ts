import { ConfigService } from '@nestjs/config';
import { TextToSpeechClient } from '@google-cloud/text-to-speech';
import type { Provider } from '@nestjs/common';
import { resolveGoogleClientAuthOptions } from './google-credentials.util';

/** DI token for the shared {@link TextToSpeechClient}. */
export const GOOGLE_TEXT_TO_SPEECH_CLIENT = 'GOOGLE_TEXT_TO_SPEECH_CLIENT';

/** Uses the same credentials as the Speech-to-Text and Translation clients. */
export const googleTextToSpeechClientProvider: Provider = {
  provide: GOOGLE_TEXT_TO_SPEECH_CLIENT,
  useFactory: (configService: ConfigService): TextToSpeechClient =>
    new TextToSpeechClient(resolveGoogleClientAuthOptions(configService)),
  inject: [ConfigService],
};
