import { Inject, Injectable } from '@nestjs/common';
import type { TextToSpeechClient } from '@google-cloud/text-to-speech';
import { GOOGLE_TEXT_TO_SPEECH_CLIENT } from '../../providers/google-text-to-speech.provider';
import { voiceFor } from '../languages';
import type { GoogleVoiceFamily } from '../model-options';

/**
 * Longest text of one request. Google allows 5,000 bytes, but Chirp 3 HD
 * refuses long sentences, and shorter parts start playing sooner.
 */
const MAX_TEXT_LENGTH = 300;

/** Turns translated sentences into speech. */
@Injectable()
export class GoogleVoiceService {
  constructor(
    @Inject(GOOGLE_TEXT_TO_SPEECH_CLIENT)
    private readonly client: TextToSpeechClient,
  ) {}

  /** Returns 16-bit mono PCM at 24 kHz. */
  async synthesize(
    text: string,
    language: string,
    family: GoogleVoiceFamily,
  ): Promise<Buffer> {
    const [response] = await this.client.synthesizeSpeech({
      input: { text },
      voice: voiceFor(language, family),
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 24000 },
    });
    if (!response.audioContent) throw new Error('No audio in the reply');
    return withoutWavHeader(Buffer.from(response.audioContent));
  }
}

/** `LINEAR16` replies start with a WAV header, which would play as a click. */
export function withoutWavHeader(audio: Buffer): Buffer {
  if (audio.toString('latin1', 0, 4) !== 'RIFF') return audio;
  let at = 12;
  while (at + 8 <= audio.length) {
    const start = at + 8;
    if (audio.toString('latin1', at, at + 4) === 'data') {
      return audio.subarray(start);
    }
    at = start + audio.readUInt32LE(at + 4);
  }
  return Buffer.alloc(0);
}

/** Splits a long text at sentence ends, then commas, then spaces. */
export function speechParts(text: string, maxLength = MAX_TEXT_LENGTH) {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > maxLength) {
    const head = rest.slice(0, maxLength);
    const end =
      lastMatchEnd(head, /[.!?؟。！？۔]/g) ||
      lastMatchEnd(head, /[,;:،؛、，]/g) ||
      lastMatchEnd(head, /\s/g) ||
      maxLength;
    parts.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function lastMatchEnd(text: string, pattern: RegExp): number {
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    end = match.index + match[0].length;
  }
  return end;
}
