/**
 * The fixed combinations of models that an AI service can run on. An option is
 * chosen by name in `ai_service_configs`, never by a caller of the API.
 */
export type ModelOption =
  | {
      name: 'google-standard' | 'google-plus';
      engine: 'google';
      translation: GoogleTranslationModel;
      voice: GoogleVoiceFamily;
    }
  | {
      name: 'gemini-live';
      engine: 'gemini';
      model: string;
      /** Set in every session, because the default copies the speaker's voice. */
      voice: string;
    };

export type GoogleTranslationModel = 'nmt' | 'translation-llm';
export type GoogleVoiceFamily = 'wavenet' | 'chirp3-hd';
export type ModelOptionName = ModelOption['name'];

export const MODEL_OPTIONS: Readonly<Record<ModelOptionName, ModelOption>> = {
  'google-standard': {
    name: 'google-standard',
    engine: 'google',
    translation: 'nmt',
    voice: 'wavenet',
  },
  'google-plus': {
    name: 'google-plus',
    engine: 'google',
    translation: 'translation-llm',
    voice: 'chirp3-hd',
  },
  'gemini-live': {
    name: 'gemini-live',
    engine: 'gemini',
    model: 'gemini-4-live-translate',
    voice: 'Kore',
  },
};

/** Throws for a name that is not on the list. */
export function modelOption(name: string): ModelOption {
  const option = Object.hasOwn(MODEL_OPTIONS, name)
    ? MODEL_OPTIONS[name as ModelOptionName]
    : undefined;
  if (!option) throw new Error(`Unknown model option ${name}`);
  return option;
}
