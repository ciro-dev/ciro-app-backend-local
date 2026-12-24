import type { FactoryProvider } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import { googleGenAiClientProvider } from './google-genai.provider';

describe('googleGenAiClientProvider', () => {
  const create = (settings: Record<string, string>): unknown =>
    (googleGenAiClientProvider as FactoryProvider).useFactory({
      get: (name: string) => settings[name],
    } as unknown as ConfigService);

  it('lets a server without Google settings start', () => {
    expect(create({})).toBeNull();
  });

  it('takes the project from the setting, or from the credentials', () => {
    expect(create({ GOOGLE_PROJECT_ID: 'p1' })).toBeInstanceOf(GoogleGenAI);
    expect(
      create({
        GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({
          client_email: 'a@example.com',
          private_key: 'test',
          project_id: 'p1',
        }),
      }),
    ).toBeInstanceOf(GoogleGenAI);
  });
});
