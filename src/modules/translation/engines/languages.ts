import { UnsupportedLanguageError } from './translation-engine';

interface LanguageCodes {
  /** Speech-to-Text code for a language given by its short code. */
  speech: string;
  /** Text-to-Speech locale. */
  voice: string;
  /** WaveNet voice of that locale. Every locale has all Chirp 3 HD voices. */
  wavenet: string;
  /** `targetLanguageCode` of Gemini Live Translate. */
  gemini: string;
}

/**
 * The 13 languages the app offers, plus Urdu. Checked against Google's voice
 * list on 2026-12-24.
 */
const LANGUAGES: Readonly<Record<string, LanguageCodes>> = {
  ar: { speech: 'ar-SA', voice: 'ar-XA', wavenet: 'A', gemini: 'ar' },
  de: { speech: 'de-DE', voice: 'de-DE', wavenet: 'G', gemini: 'de' },
  en: { speech: 'en-US', voice: 'en-US', wavenet: 'F', gemini: 'en' },
  es: { speech: 'es-ES', voice: 'es-ES', wavenet: 'F', gemini: 'es' },
  fr: { speech: 'fr-FR', voice: 'fr-FR', wavenet: 'F', gemini: 'fr' },
  hi: { speech: 'hi-IN', voice: 'hi-IN', wavenet: 'A', gemini: 'hi' },
  it: { speech: 'it-IT', voice: 'it-IT', wavenet: 'E', gemini: 'it' },
  ja: { speech: 'ja-JP', voice: 'ja-JP', wavenet: 'A', gemini: 'ja' },
  ko: { speech: 'ko-KR', voice: 'ko-KR', wavenet: 'A', gemini: 'ko' },
  pt: { speech: 'pt-BR', voice: 'pt-BR', wavenet: 'A', gemini: 'pt-BR' },
  ru: { speech: 'ru-RU', voice: 'ru-RU', wavenet: 'A', gemini: 'ru' },
  tr: { speech: 'tr-TR', voice: 'tr-TR', wavenet: 'A', gemini: 'tr' },
  ur: { speech: 'ur-PK', voice: 'ur-IN', wavenet: 'A', gemini: 'ur' },
  zh: {
    speech: 'cmn-Hans-CN',
    voice: 'cmn-CN',
    wavenet: 'A',
    gemini: 'zh-Hans',
  },
};

/** `ar-EG` → `ar`. Google's speech code for Mandarin, `cmn`, is `zh`. */
export function baseLanguage(code: string): string {
  const base = code.split('-')[0].toLowerCase();
  return base === 'cmn' ? 'zh' : base;
}

/** True when two codes share a base language, such as `en-US` and `en` (FR-012). */
export function isSameLanguage(a: string, b: string): boolean {
  return baseLanguage(a) === baseLanguage(b);
}

export function isSupportedLanguage(code: string): boolean {
  return Object.hasOwn(LANGUAGES, baseLanguage(code));
}

function codesOf(language: string): LanguageCodes {
  const base = baseLanguage(language);
  if (!Object.hasOwn(LANGUAGES, base)) {
    throw new UnsupportedLanguageError(language);
  }
  return LANGUAGES[base];
}

/** Speech-to-Text code. A code with a region, such as `ar-EG`, is kept. */
export function speechCode(language: string): string {
  const { speech } = codesOf(language);
  return language.includes('-') ? language : speech;
}

export function geminiCode(language: string): string {
  return codesOf(language).gemini;
}

/** Text-to-Speech voice for a target language. */
export function voiceFor(
  language: string,
  family: 'wavenet' | 'chirp3-hd',
): { languageCode: string; name: string } {
  const { voice, wavenet } = codesOf(language);
  return {
    languageCode: voice,
    name:
      family === 'wavenet'
        ? `${voice}-Wavenet-${wavenet}`
        : `${voice}-Chirp3-HD-Kore`,
  };
}
