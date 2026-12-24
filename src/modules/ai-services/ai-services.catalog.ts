/** AI services whose provider can be changed without a deploy (Task 5). */
export const AI_SERVICES = [
  'call_captions',
  'call_voice',
  'talk_translate',
  'reels_moderation',
] as const;
export type AiService = (typeof AI_SERVICES)[number];

export function isAiService(name: string): name is AiService {
  return (AI_SERVICES as readonly string[]).includes(name);
}

interface AiServiceRules {
  /** Every option of this service. Any other name is refused. */
  options: readonly string[];
  /** The option of a new record. */
  default: string;
  /**
   * Options for test users only. `google-plus` stays here until an Arabic
   * speaker has reviewed its translation and voice (Task 13).
   */
  testOnly: readonly string[];
  /** Options that production never uses. */
  notInProduction: readonly string[];
  /** Options that can't be a fallback, in any environment. */
  notAsFallback: readonly string[];
}

const TRANSLATION: AiServiceRules = {
  options: ['google-standard', 'google-plus', 'gemini-live'],
  default: 'google-standard',
  testOnly: ['google-plus'],
  notInProduction: [],
  notAsFallback: [],
};

export const AI_SERVICE_RULES: Readonly<Record<AiService, AiServiceRules>> = {
  call_captions: TRANSLATION,
  call_voice: TRANSLATION,
  talk_translate: TRANSLATION,
  reels_moderation: {
    options: ['sightengine', 'stub'],
    default: 'sightengine',
    testOnly: [],
    // It approves almost everything.
    notInProduction: ['stub'],
    notAsFallback: ['stub'],
  },
};

/** The names an admin may set, per field of the record. */
export function allowedOptions(service: AiService, production: boolean) {
  const rules = AI_SERVICE_RULES[service];
  const testOption = rules.options.filter(
    (option) => !(production && rules.notInProduction.includes(option)),
  );
  const option = testOption.filter((name) => !rules.testOnly.includes(name));
  const fallback = option.filter((name) => !rules.notAsFallback.includes(name));
  return { option, fallback, testOption };
}
