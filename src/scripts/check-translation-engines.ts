import { readFileSync } from 'fs';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { GeminiEngine } from '../modules/translation/engines/gemini/gemini.engine';
import {
  GoogleVoiceService,
  withoutWavHeader,
} from '../modules/translation/engines/google/google-voice.service';
import { GoogleEngine } from '../modules/translation/engines/google/google.engine';
import {
  MODEL_OPTIONS,
  modelOption,
} from '../modules/translation/engines/model-options';
import {
  isAudible,
  PcmChunker,
  to16k,
} from '../modules/translation/engines/pcm';
import { TranslationEngines } from '../modules/translation/engines/translation-engines';
import { googleGenAiClientProvider } from '../modules/translation/providers/google-genai.provider';
import { googleSpeechClientProvider } from '../modules/translation/providers/google-speech.provider';
import { googleTextToSpeechClientProvider } from '../modules/translation/providers/google-text-to-speech.provider';
import { googleTranslateClientProvider } from '../modules/translation/providers/google-translate.provider';
import { TranslationService } from '../modules/translation/services/translation.service';
import {
  TRANSLATION_CONFIG,
  translationConfigFactory,
} from '../modules/translation/translation.config';
import { ConfigService } from '@nestjs/config';

/**
 * Sends the same speech through every translation option, with the server's
 * own Google credentials, and prints the text and the times. It uses no
 * database. Without a recording, it makes one with Text-to-Speech.
 *
 *   node dist/scripts/check-translation-engines.js [from] [to] [recording.wav]
 *
 * A recording is a WAV file with 16-bit mono PCM at 16 kHz.
 */
const SAMPLES: Record<string, string> = {
  ar: 'مرحبا، كيف حالك اليوم؟ أريد أن أحجز غرفة لليلتين من فضلك.',
  en: 'Hello, how are you today? I would like to book a room for two nights.',
};

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  providers: [
    TranslationEngines,
    GoogleEngine,
    GeminiEngine,
    GoogleVoiceService,
    TranslationService,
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
})
class EnginesModule {}

async function run(
  engines: TranslationEngines,
  name: string,
  from: string,
  to: string,
  speech16k: Buffer,
): Promise<string> {
  const lines: string[] = [];
  const problems: string[] = [];
  let audioBytes = 0;
  let releasedAt = 0;
  let firstTextAt = 0;
  let firstAudioAt = 0;
  const model = modelOption(name);
  const session = await engines.for(model).open(
    { model, sourceLanguage: from, wantAudio: true },
    {
      onSourceText: (text, isFinal) => {
        if (isFinal) lines.push(`  heard:      ${text}`);
      },
      onTranslatedText: (_target, text, isFinal) => {
        firstTextAt ||= Date.now();
        if (isFinal) lines.push(`  translated: ${text}`);
      },
      onAudio: (_target, pcm24k) => {
        if (!isAudible(pcm24k)) return;
        firstAudioAt ||= Date.now();
        audioBytes += pcm24k.length;
      },
      onError: (reason) => problems.push(reason),
    },
  );
  try {
    await session.addTarget(to);
    // At the speed of speech, as the app sends it.
    for (const chunk of new PcmChunker(3200).push(speech16k)) {
      session.sendAudio(chunk);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    releasedAt = Date.now();
    await session.endInput();
  } finally {
    await session.close();
  }
  const since = (at: number) => (at ? `${at - releasedAt} ms` : 'never');
  return [
    `${name}: ${problems.length ? `FAILED (${problems.join(', ')})` : 'OK'}`,
    ...lines,
    `  audio: ${(audioBytes / 48_000).toFixed(1)} s`,
    `  after the button is released: first text ${since(firstTextAt)}, first audio ${since(firstAudioAt)}, done ${Date.now() - releasedAt} ms`,
  ].join('\n');
}

async function main(): Promise<void> {
  const [from = 'ar', to = 'en', file] = process.argv.slice(2);
  const app = await NestFactory.createApplicationContext(EnginesModule, {
    logger: ['error', 'warn'],
  });
  const sample = SAMPLES[from.split('-')[0]];
  if (!file && !sample) {
    throw new Error(`There is no sample in ${from}. Give a recording`);
  }
  const speech = file
    ? withoutWavHeader(readFileSync(file))
    : to16k(
        await app.get(GoogleVoiceService).synthesize(sample, from, 'wavenet'),
      );

  const engines = app.get(TranslationEngines);
  const results = await Promise.all(
    Object.keys(MODEL_OPTIONS).map((name) =>
      run(engines, name, from, to, speech).catch(
        (error: Error) => `${name}: FAILED (${error.message})`,
      ),
    ),
  );
  console.log(results.join('\n\n'));
  await app.close();
  process.exit(results.some((r) => r.includes('FAILED')) ? 1 : 0);
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
