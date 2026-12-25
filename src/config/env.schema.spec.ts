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

  it('needs the store link for a forced update', () => {
    const update = (min: string, link?: string) =>
      problems({
        ...BASE,
        NODE_ENV: 'development',
        MIN_APP_BUILD_IOS: min,
        REELS_IOS_STORE_URL: link,
      });
    expect(update('220')).toEqual(['REELS_IOS_STORE_URL']);
    expect(update('220', '')).toEqual(['REELS_IOS_STORE_URL']);
    expect(update('220', 'https://apps.apple.com/app/id1')).toEqual([]);
    expect(update('', '')).toEqual([]);
    expect(update('0')).toEqual([]);
    expect(update('2.1', 'https://apps.apple.com/app/id1')).toEqual([
      'MIN_APP_BUILD_IOS',
    ]);
  });

  describe('the login for store reviewers', () => {
    const withReview = (REVIEW_PHONE_NUMBER?: string, code?: string) => ({
      ...BASE,
      NODE_ENV: 'development',
      REVIEW_PHONE_NUMBER,
      REVIEW_LOGIN_CODE: code,
    });
    const NUMBER = '+966500000000';

    it('is optional', () => {
      expect(problems(withReview())).toEqual([]);
      expect(problems(withReview('', ''))).toEqual([]);
      expect(problems(withReview(NUMBER, '840317'))).toEqual([]);
    });

    it.each(['0500000000', '+966 50 000 0000', '966500000000'])(
      'refuses %s, which no login would match',
      (number) => {
        expect(problems(withReview(number, '840317'))).toEqual([
          'REVIEW_PHONE_NUMBER',
        ]);
      },
    );

    it.each([undefined, '', '123456', '654321', '000000', '84031', 'abcdef'])(
      'refuses the code %s',
      (code) => {
        const env = withReview(NUMBER, code);
        expect(problems(env)).toEqual(['REVIEW_LOGIN_CODE']);
        if (!code) return;
        // The message goes to the log, where the code must not appear.
        const { error } = envSchema.validate(env, { allowUnknown: true });
        expect(error?.message).not.toContain(code);
      },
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

    it('sends to the iPhone apps of the App Store, not to test builds', () => {
      const withKey = { ...production, APNS_KEY_ID: 'KEY' };
      expect(problems({ ...withKey, APNS_ENV: 'production' })).toEqual([]);
      for (const APNS_ENV of ['sandbox', '', undefined]) {
        expect(problems({ ...withKey, APNS_ENV })).toEqual(['APNS_ENV']);
      }
      // As `.env.example` has it, before there is an Apple key.
      expect(
        problems({ ...production, APNS_KEY_ID: '', APNS_ENV: 'sandbox' }),
      ).toEqual([]);
    });

    it('starts without an admin key, which closes the admin routes', () => {
      expect(problems({ ...production, ADMIN_API_KEY: '' })).toEqual([]);
    });
  });
});
