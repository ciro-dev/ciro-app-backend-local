import { Inject, Injectable } from '@nestjs/common';
import type { GoogleGenAI } from '@google/genai';
import { GOOGLE_GENAI_CLIENT } from '../../providers/google-genai.provider';
import { geminiCode } from '../languages';
import type { ModelOption } from '../model-options';
import { PcmChunker } from '../pcm';
import type {
  EngineCallbacks,
  EngineOptions,
  EngineSession,
  TranslationEngine,
} from '../translation-engine';
import { GeminiTarget } from './gemini-target';
import {
  CHUNK_BYTES,
  CHUNK_MS,
  LiveConnection,
  SILENT_CHUNK,
} from './live-connection';

/** A muted microphone sends nothing. After this long, silence goes in instead. */
const INPUT_GAP_MS = 300;

/** Gemini Live Translate, through Google Cloud. */
@Injectable()
export class GeminiEngine implements TranslationEngine {
  readonly name = 'gemini';

  constructor(
    @Inject(GOOGLE_GENAI_CLIENT) private readonly client: GoogleGenAI | null,
  ) {}

  open(options: EngineOptions, on: EngineCallbacks): Promise<EngineSession> {
    const { model } = options;
    if (model.engine !== 'gemini') {
      return Promise.reject(
        new Error(`${model.name} does not run on the gemini engine`),
      );
    }
    if (!this.client) {
      return Promise.reject(new Error('Gemini needs GOOGLE_PROJECT_ID'));
    }
    return Promise.resolve(new GeminiSession(this.client, model, options, on));
  }
}

/**
 * One connection per target language, because a connection takes one. The
 * model hears everything, silence included: it finds the pauses itself.
 */
class GeminiSession implements EngineSession {
  private readonly targets = new Map<string, GeminiTarget>();
  private readonly chunker = new PcmChunker(CHUNK_BYTES);
  private lastAudioAt = Date.now();
  private readonly gapTimer: NodeJS.Timeout;
  private ended = false;

  constructor(
    private readonly client: GoogleGenAI,
    private readonly model: Extract<ModelOption, { engine: 'gemini' }>,
    private readonly options: EngineOptions,
    private readonly on: EngineCallbacks,
  ) {
    this.gapTimer = setInterval(() => {
      if (Date.now() - this.lastAudioAt >= INPUT_GAP_MS) {
        this.send(SILENT_CHUNK);
      }
    }, CHUNK_MS);
  }

  async addTarget(language: string): Promise<void> {
    if (this.targets.has(language)) return;
    const targetLanguageCode = geminiCode(language);
    const target: GeminiTarget = new GeminiTarget(
      language,
      this.options.wantAudio,
      (on) =>
        LiveConnection.open(
          this.client,
          {
            model: this.model.model,
            voice: this.model.voice,
            targetLanguageCode,
          },
          on,
        ),
      {
        ...this.on,
        // Every connection hears the same speech. Report it once.
        onSourceText: (...source) => {
          const [first] = this.targets.values();
          if (first === target) this.on.onSourceText(...source);
        },
      },
    );
    this.targets.set(language, target);
    try {
      await target.open();
    } catch (error) {
      this.targets.delete(language);
      throw error;
    }
  }

  removeTarget(language: string): Promise<void> {
    this.targets.get(language)?.close();
    this.targets.delete(language);
    return Promise.resolve();
  }

  sendAudio(pcm16k: Buffer): void {
    if (this.ended) return;
    this.lastAudioAt = Date.now();
    for (const chunk of this.chunker.push(pcm16k)) this.send(chunk);
  }

  async endInput(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.gapTimer);
    const rest = this.chunker.flush();
    if (rest) this.send(rest);
    await Promise.all([...this.targets.values()].map((t) => t.endInput()));
  }

  close(): Promise<void> {
    this.ended = true;
    clearInterval(this.gapTimer);
    for (const target of this.targets.values()) target.close();
    this.targets.clear();
    return Promise.resolve();
  }

  private send(chunk: Buffer): void {
    for (const target of this.targets.values()) target.send(chunk);
  }
}
