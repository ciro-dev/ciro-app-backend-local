import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import type { Provider } from '@nestjs/common';
import { resolveGoogleClientAuthOptions } from './google-credentials.util';

/** DI token for the shared {@link GoogleGenAI} client. */
export const GOOGLE_GENAI_CLIENT = 'GOOGLE_GENAI_CLIENT';

/**
 * Gemini through Google Cloud, with the same credentials as the other Google
 * clients, so no extra API key is needed. Live Translate runs in `global` only.
 *
 * `null` without a project, because this client throws then. Every server
 * must start, also one that never uses Gemini.
 */
export const googleGenAiClientProvider: Provider = {
  provide: GOOGLE_GENAI_CLIENT,
  useFactory: (configService: ConfigService): GoogleGenAI | null => {
    const { projectId, credentials, keyFilename } =
      resolveGoogleClientAuthOptions(configService);
    const project = projectId ?? credentials?.project_id;
    if (!project) return null;
    return new GoogleGenAI({
      enterprise: true,
      project,
      location: 'global',
      googleAuthOptions: { projectId: project, credentials, keyFilename },
    });
  },
  inject: [ConfigService],
};
