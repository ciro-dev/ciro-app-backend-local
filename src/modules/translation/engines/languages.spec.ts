import {
  baseLanguage,
  geminiCode,
  isSameLanguage,
  isSupportedLanguage,
  speechCode,
  voiceFor,
} from './languages';
import { UnsupportedLanguageError } from './translation-engine';

describe('languages', () => {
  it('knows every language the app offers', () => {
    const offered = 'en ar fr es de it pt ru zh ja ko hi tr'.split(' ');
    for (const language of offered) {
      expect(isSupportedLanguage(language)).toBe(true);
      expect(speechCode(language)).toMatch(/-/);
      expect(voiceFor(language, 'wavenet').name).toMatch(/-Wavenet-[A-Z]$/);
      expect(voiceFor(language, 'chirp3-hd').name).toMatch(/-Chirp3-HD-Kore$/);
      expect(geminiCode(language)).toBeTruthy();
    }
  });

  it('keeps the kind of Arabic for speech, and drops it elsewhere', () => {
    expect(speechCode('ar-EG')).toBe('ar-EG');
    expect(speechCode('ar-SA')).toBe('ar-SA');
    expect(geminiCode('ar-EG')).toBe('ar');
    expect(voiceFor('ar-EG', 'chirp3-hd').languageCode).toBe('ar-XA');
  });

  it('uses the codes that Google expects for Chinese and Portuguese', () => {
    expect(speechCode('zh')).toBe('cmn-Hans-CN');
    expect(baseLanguage('cmn-Hans-CN')).toBe('zh');
    expect(geminiCode('zh')).toBe('zh-Hans');
    expect(geminiCode('pt')).toBe('pt-BR');
  });

  it('compares base languages', () => {
    expect(isSameLanguage('en-US', 'en-GB')).toBe(true);
    expect(isSameLanguage('ar-EG', 'en')).toBe(false);
  });

  it('refuses others, and names of object members', () => {
    expect(() => speechCode('nl')).toThrow(UnsupportedLanguageError);
    expect(isSupportedLanguage('constructor')).toBe(false);
  });
});
