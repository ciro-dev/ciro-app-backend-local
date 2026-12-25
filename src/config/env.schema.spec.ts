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

/** What production needs on top of that, so that no part fails silently. */
const NEEDED = {
  FRONTEND_URL: 'https://admin.example',
  FIREBASE_SERVICE_ACCOUNT: '{}',
  SIGHTENGINE_API_USER: 'user',
  SIGHTENGINE_API_SECRET: 'secret',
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

  it('needs MONGODB_URI or its older name', () => {
    const env = { ...BASE, NODE_ENV: 'development', MONGODB_URI: undefined };
    expect(problems(env)).toEqual(['MONGODB_URI']);
    expect(problems({ ...env, MONGODB_URI_REPLICA: '' })).toEqual([
      'MONGODB_URI',
    ]);
    expect(problems({ ...env, MONGODB_URI_REPLICA: BASE.MONGODB_URI })).toEqual(
      [],
    );
  });

  describe('in production', () => {
    const production = {
      ...BASE,
      ...SMS,
      ...NEEDED,
      NODE_ENV: 'production',
    };

    it('starts with every setting', () => {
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

    it.each(['SMS_API_KEY', 'SMS_SENDER_ID', ...Object.keys(NEEDED)])(
      'needs %s',
      (name) => {
        expect(problems({ ...production, [name]: '' })).toEqual([name]);
        expect(problems({ ...production, [name]: undefined })).toEqual([name]);
      },
    );

    it.each(['https://admin.example/', 'https://admin.example/app', 'admin'])(
      'refuses FRONTEND_URL=%s, which no browser would match',
      (FRONTEND_URL) => {
        expect(problems({ ...production, FRONTEND_URL })).toEqual([
          'FRONTEND_URL',
        ]);
      },
    );

    it.each(['JWT_SECRET', 'ADMIN_API_KEY'])(
      'refuses a %s that somebody could guess',
      (name) => {
        const env = { ...production, [name]: 'x'.repeat(31) };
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
