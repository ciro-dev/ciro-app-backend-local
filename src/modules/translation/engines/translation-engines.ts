import { Injectable } from '@nestjs/common';
import { GeminiEngine } from './gemini/gemini.engine';
import { GoogleEngine } from './google/google.engine';
import type { ModelOption } from './model-options';
import type { TranslationEngine } from './translation-engine';

/** Finds the engine that runs an option. */
@Injectable()
export class TranslationEngines {
  private readonly engines: Record<ModelOption['engine'], TranslationEngine>;

  constructor(google: GoogleEngine, gemini: GeminiEngine) {
    this.engines = { google, gemini };
  }

  for(model: ModelOption): TranslationEngine {
    return this.engines[model.engine];
  }
}
