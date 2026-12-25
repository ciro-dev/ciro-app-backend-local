import type { ConfigService } from '@nestjs/config';
import { assertAppleConfig, readAppleConfig } from './apple.config';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '64B7F0C2A1D3E4F5A6B7C8D9';

function read(settings: Record<string, unknown>) {
  return readAppleConfig({
    get: (name: string) => settings[name],
  } as unknown as ConfigService);
}

describe('readAppleConfig', () => {
  it('reads every setting', () => {
    expect(
      read({
        NODE_ENV: 'production',
        APPLE_BUNDLE_ID: ' com.example.app ',
        APPLE_APP_APPLE_ID: '1234567890',
        APPLE_SANDBOX_USER_IDS: ` ${USER_A} ,${USER_B},`,
      }),
    ).toEqual({
      bundleId: 'com.example.app',
      appAppleId: 1234567890,
      sandboxUserIds: new Set([USER_A, USER_B.toLowerCase()]),
      production: true,
      problems: [],
    });
  });

  it('reads the number of the store reviewers while it has a code', () => {
    const REVIEW_PHONE_NUMBER = '+966500000001';
    expect(read({ REVIEW_PHONE_NUMBER }).reviewPhoneNumber).toBeUndefined();
    expect(
      read({ REVIEW_PHONE_NUMBER, REVIEW_LOGIN_CODE: '840317' })
        .reviewPhoneNumber,
    ).toBe(REVIEW_PHONE_NUMBER);
  });

  it('reads the app ID that Joi gave as a number', () => {
    expect(read({ APPLE_APP_APPLE_ID: 1234567890 }).appAppleId).toBe(
      1234567890,
    );
  });

  it('leaves out what is not set, outside production', () => {
    expect(read({ NODE_ENV: 'staging', APPLE_BUNDLE_ID: '' })).toEqual({
      bundleId: undefined,
      appAppleId: undefined,
      sandboxUserIds: new Set(),
      production: false,
      problems: [],
    });
  });

  it.each(['0', '12ab', '-5', '1.5', '99999999999999999999'])(
    'names an app ID of %p as a problem',
    (value) => {
      expect(read({ APPLE_APP_APPLE_ID: value })).toMatchObject({
        appAppleId: undefined,
        problems: ["APPLE_APP_APPLE_ID must be the app's numeric Apple ID"],
      });
    },
  );

  it('names a wrong user ID by its place, never by its value', () => {
    const { sandboxUserIds, problems } = read({
      APPLE_SANDBOX_USER_IDS: `${USER_A},someone@example.test`,
    });

    expect(sandboxUserIds).toEqual(new Set([USER_A]));
    expect(problems).toEqual([
      'entry 2 of APPLE_SANDBOX_USER_IDS is not a user ID',
    ]);
  });
});

describe('assertAppleConfig', () => {
  it('passes with the bundle ID outside production', () => {
    expect(() =>
      assertAppleConfig(read({ APPLE_BUNDLE_ID: 'com.example.app' })),
    ).not.toThrow();
  });

  it('passes in production with the bundle ID and the app ID', () => {
    expect(() =>
      assertAppleConfig(
        read({
          NODE_ENV: 'production',
          APPLE_BUNDLE_ID: 'com.example.app',
          APPLE_APP_APPLE_ID: '1234567890',
        }),
      ),
    ).not.toThrow();
  });

  it('names everything that is missing or wrong at once', () => {
    expect(() =>
      assertAppleConfig(
        read({ NODE_ENV: 'production', APPLE_SANDBOX_USER_IDS: 'x' }),
      ),
    ).toThrow(
      'Apple in-app purchase is selected, but entry 1 of APPLE_SANDBOX_USER_IDS is not a user ID; APPLE_BUNDLE_ID is required; APPLE_APP_APPLE_ID is required in production',
    );
  });
});
