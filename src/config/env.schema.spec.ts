import { envSchema } from './env.schema';

/** The settings every server needs, whatever NODE_ENV is. */
const BASE = {
  MONGODB_URI: 'mongodb://db/app?replicaSet=rs0',
  JWT_SECRET: 'a-test-secret-of-at-least-32-characters',
  LIVEKIT_API_KEY: 'key',
  LIVEKIT_API_SECRET: 'secret',
  LIVEKIT_WS_URL: 'wss://livekit.example',
};

const SMS = {
  SMS_PROVIDER: 'taqnyat',
  SMS_API_KEY: 'sms-key',
  SMS_SENDER_ID: 'Ciro',
};

/** The names of the settings that stop the start; empty when it starts. */
function problems(env: Record<string, string | undefined>): string[] {
  const { error } = envSchema.validate(env, {
    abortEarly: false,
    allowUnknown: true,
  });
  return [...new Set((error?.details ?? []).map((d) => String(d.path[0])))];
}

describe('envSchema', () => {
  it('starts in development with the test login code', () => {
    expect(problems({ ...BASE, NODE_ENV: 'development' })).toEqual([]);
  });

  it('refuses to start without NODE_ENV', () => {
    expect(problems(BASE)).toEqual(['NODE_ENV']);
  });

  it.each(['prod', 'Production', ''])('refuses NODE_ENV=%j', (NODE_ENV) => {
    expect(problems({ ...BASE, NODE_ENV })).toEqual(['NODE_ENV']);
  });

  describe('in production', () => {
    const production = { ...BASE, ...SMS, NODE_ENV: 'production' };

    it('starts with a real SMS provider', () => {
      expect(problems(production)).toEqual([]);
    });

    it('refuses the test login code', () => {
      expect(problems({ ...production, SMS_PROVIDER: 'none' })).toContain(
        'SMS_PROVIDER',
      );
    });

    it('refuses a missing SMS provider', () => {
      expect(problems({ ...production, SMS_PROVIDER: undefined })).toContain(
        'SMS_PROVIDER',
      );
    });

    it.each(['SMS_API_KEY', 'SMS_SENDER_ID'])('needs %s', (name) => {
      expect(problems({ ...production, [name]: '' })).toEqual([name]);
    });

    it.each(['JWT_SECRET', 'ADMIN_API_KEY'])(
      'refuses a %s that somebody could guess',
      (name) => {
        const env = { ...BASE, ...SMS, [name]: 'x'.repeat(31) };
        for (const NODE_ENV of ['staging', 'production']) {
          expect(problems({ ...env, NODE_ENV })).toEqual([name]);
        }
        expect(problems({ ...env, NODE_ENV: 'development' })).toEqual([]);
      },
    );

    it('starts without an admin key, which closes the admin routes', () => {
      expect(problems({ ...production, ADMIN_API_KEY: '' })).toEqual([]);
    });
  });
});
