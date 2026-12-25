import * as Joi from 'joi';
import { PHONE_NUMBER } from '../common/decorators/is-phone-number.decorator';

/** A secret that nobody can guess, on servers that other people can reach. */
const secret = Joi.string().when('NODE_ENV', {
  is: Joi.valid('staging', 'production'),
  then: Joi.string().min(32),
});

/**
 * A setting that production cannot do without. The server would start, and a
 * part of the app would fail with nobody noticing. `.invalid('')`: see
 * SMS_API_KEY.
 */
const neededInProduction = Joi.string()
  .allow('')
  .when('NODE_ENV', {
    is: 'production',
    then: Joi.string().min(1).invalid('').required(),
  });

/** The app sends people there to update, so a minimum build needs the link. */
const storeUrl = (minimumBuild: string) =>
  Joi.string()
    .allow('')
    .when(minimumBuild, {
      is: Joi.number().min(1).required(),
      then: Joi.string()
        .uri({ scheme: ['https'] })
        .invalid('')
        .required(),
    });

/**
 * The server's settings, checked when it starts: a missing or wrong one stops
 * the start with a message that names it.
 */
export const envSchema = Joi.object({
  // Decides which rules below apply. Required: without it a public server
  // would start with the login code 123456 for every phone number.
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'staging', 'production')
    .required(),
  PORT: Joi.number().default(3000),
  // The database: one of the two is enough (config/mongo-uri.ts).
  MONGODB_URI_REPLICA: Joi.string().optional().allow(''),
  MONGODB_URI: Joi.string().when('MONGODB_URI_REPLICA', {
    is: Joi.string().min(1).required(),
    otherwise: Joi.required(),
  }),
  REDIS_URL: Joi.string().default('redis://localhost:6379'),
  JWT_SECRET: secret.required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('7d'),
  LIVEKIT_API_KEY: Joi.string().required(),
  LIVEKIT_API_SECRET: Joi.string().required(),
  LIVEKIT_WS_URL: Joi.string().required(),
  // The website that browsers may call this server from (CORS). A browser
  // compares it letter by letter with its own address, so a path or a slash
  // at the end would refuse everybody.
  FRONTEND_URL: neededInProduction.pattern(/^https?:\/\/[^/]+$/).messages({
    'string.pattern.base':
      'FRONTEND_URL must be an address without a path, such as https://admin.example.com',
  }),
  // The JSON key of the Firebase project. Without it no phone gets a push.
  FIREBASE_SERVICE_ACCOUNT: neededInProduction,

  // On-Demand Real-time Video Call Translation (specs/001-realtime-call-translation)
  GOOGLE_APPLICATION_CREDENTIALS: Joi.string().optional().allow(''),
  GOOGLE_APPLICATION_CREDENTIALS_JSON: Joi.string().optional().allow(''),
  GOOGLE_PROJECT_ID: Joi.string().optional().allow(''),
  TRANSLATION_PRIMARY_LANGUAGE: Joi.string().default('en-US'),
  TRANSLATION_CANDIDATE_LANGUAGES: Joi.string().default('ar-SA,fr-FR,es-ES'),
  TRANSLATION_INTERIM_RATE_PER_SEC: Joi.number().default(2),
  TRANSLATION_IDLE_GRACE_MS: Joi.number().default(10000),
  TRANSLATION_LOW_BALANCE_SECONDS: Joi.number().default(30),
  TRANSLATION_ACTIVATION_MIN_SECONDS: Joi.number().default(1),
  TRANSLATION_WORKER_ROLE: Joi.string().default('translation-worker'),

  // Reels content moderation (specs/021-reels-video-feed, v3 upload).
  // The provider is chosen in `ai_service_configs`. Without the keys every new
  // reel waits forever for its check.
  SIGHTENGINE_API_USER: neededInProduction,
  SIGHTENGINE_API_SECRET: neededInProduction,

  // Reels reporting & reposting (specs/021-reels-video-feed, v4)
  REEL_REPORT_AUTOHIDE_THRESHOLD: Joi.number().default(25),
  REEL_REPORT_DAILY_LIMIT: Joi.number().default(20),
  ADMIN_API_KEY: secret.optional().allow(''),
  // EdfaPay Checkout. The client key turns it on; the password and the
  // return URL are required with it. The `is` schemas need `.required()`:
  // without it they also match a missing client key. Without EdfaPay
  // settings the server starts and top-up answers 503. EDFAPAY_CURRENCY
  // is not read: payments are in SAR.
  EDFAPAY_CLIENT_KEY: Joi.string().optional().allow(''),
  EDFAPAY_PASSWORD: Joi.when('EDFAPAY_CLIENT_KEY', {
    is: Joi.string().min(1).required(),
    then: Joi.string().min(1).required(),
    otherwise: Joi.string().optional().allow(''),
  }),
  EDFAPAY_RETURN_URL: Joi.when('EDFAPAY_CLIENT_KEY', {
    is: Joi.string().min(1).required(),
    then: Joi.string()
      .uri({ scheme: ['https'] })
      .required(),
    otherwise: Joi.string()
      .uri({ scheme: ['https'] })
      .optional()
      .allow(''),
  }),
  // Empty uses the EdfaPay provider's default checkout URL.
  EDFAPAY_PAYMENT_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .pattern(/^https:\/\/([a-z0-9-]+\.)*edfapay\.com\//i)
    .messages({
      'string.pattern.base':
        'EDFAPAY_PAYMENT_URL must be an https URL on edfapay.com',
    })
    .optional()
    .allow(''),
  // Apple in-app purchase (Payment task 7). Checked at startup only when
  // a PAYMENT_PROVIDER_* setting names `apple`: the bundle ID is then
  // required, and the app's Apple ID too in production.
  APPLE_BUNDLE_ID: Joi.string().optional().allow(''),
  APPLE_APP_APPLE_ID: Joi.string()
    .pattern(/^[1-9][0-9]*$/)
    .messages({
      'string.pattern.base':
        "APPLE_APP_APPLE_ID must be the app's numeric Apple ID",
    })
    .optional()
    .allow(''),
  APPLE_SANDBOX_USER_IDS: Joi.string().optional().allow(''),

  // Kids allowance (specs/026-kids-allowance-watch)
  ISSUER_PROVIDER: Joi.string().valid('stub').default('stub'),
  ALLOWANCE_MAX_AMOUNT_HALALAS: Joi.number().integer().min(1).default(1000000),
  ALLOWANCE_MAX_REQUEST_HALALAS: Joi.number().integer().min(1).default(50000),
  // Pushes that go straight to Apple: iPhone calls, and the watch. For calls
  // APPLE_BUNDLE_ID is needed too.
  APNS_KEY_ID: Joi.string().optional().allow(''),
  APNS_TEAM_ID: Joi.string().optional().allow(''),
  APNS_PRIVATE_KEY: Joi.string().optional().allow(''),
  APNS_WATCH_TOPIC: Joi.string().optional().allow(''),
  // Apps from the App Store and TestFlight belong to `production`. On `sandbox`
  // Apple calls their tokens wrong, and the server would forget them all.
  APNS_ENV: Joi.string()
    .valid('sandbox', 'production')
    .optional()
    .allow('')
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.when('APNS_KEY_ID', {
        is: Joi.string().min(1).required(),
        then: Joi.string().invalid('', 'sandbox').required(),
      }),
    }),
  OPS_ALERT_WEBHOOK_URL: Joi.string().uri().optional().allow(''),

  // SMS (login OTP). 'none' logs the message and uses the fixed dev
  // code 123456; 'taqnyat' sends real SMS and needs a key and sender.
  // 'none' is refused in production: there every login code would be
  // the known 123456 and no SMS would ever be sent.
  SMS_PROVIDER: Joi.string()
    .valid('none', 'taqnyat')
    .default('none')
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string().invalid('none').required(),
    }),
  // `.invalid('')` is needed: the base `.allow('')` survives the
  // conditional merge and would let an empty string satisfy `.required()`.
  SMS_API_KEY: Joi.string()
    .allow('')
    .default('')
    .when('SMS_PROVIDER', {
      is: 'taqnyat',
      then: Joi.string().min(1).invalid('').required(),
    }),
  SMS_SENDER_ID: Joi.string()
    .allow('')
    .default('')
    .when('SMS_PROVIDER', {
      is: 'taqnyat',
      then: Joi.string().min(1).invalid('').required(),
    }),
  SMS_ENDPOINT_URL: Joi.string()
    .uri()
    .default('https://api.taqnyat.sa/v1/messages'),
  // Country codes that get SMS, such as `966,20`. Codes to other countries are
  // refused, because fraudsters earn money from SMS to expensive numbers.
  SMS_COUNTRY_CODES: Joi.string()
    .pattern(/^\d{1,3}(,\d{1,3})*$/)
    .default('966'),
  // The most SMS in 24 hours. Ops gets an alert at 80% and at the maximum.
  SMS_DAILY_MAX: Joi.number().integer().min(1).default(1000),
  // Login for the people who review the app for the stores (review-login.ts).
  // The messages do not repeat the value, so the code stays out of the log.
  REVIEW_PHONE_NUMBER: Joi.string().allow('').pattern(PHONE_NUMBER).messages({
    'string.pattern.base':
      'REVIEW_PHONE_NUMBER must be a phone number such as +966500000000',
  }),
  REVIEW_LOGIN_CODE: Joi.string()
    .allow('')
    .when('REVIEW_PHONE_NUMBER', {
      is: Joi.string().min(1).required(),
      then: Joi.string()
        .pattern(/^\d{6}$/)
        // What anybody would try first.
        .pattern(/^(?:(\d)\1{5}|123456|654321)$/, { invert: true })
        .invalid('')
        .required()
        .messages({
          'string.pattern.base': 'REVIEW_LOGIN_CODE must have 6 digits',
          'string.pattern.invert.base': 'REVIEW_LOGIN_CODE is easy to guess',
        }),
    }),

  // Links that open the app (profile QR code). Defaults are in
  // src/modules/app-links/app-links.util.ts.
  APP_LINK_BASE_URL: Joi.string().uri().optional().allow(''),
  IOS_APP_ID: Joi.string().optional().allow(''),
  ANDROID_PACKAGE_NAME: Joi.string().optional().allow(''),
  ANDROID_CERT_SHA256: Joi.string().optional().allow(''),
  REELS_IOS_STORE_URL: storeUrl('MIN_APP_BUILD_IOS'),
  REELS_ANDROID_STORE_URL: storeUrl('MIN_APP_BUILD_ANDROID'),
  // Forced update (GET /app/version). Older builds of the app stop working.
  MIN_APP_BUILD_IOS: Joi.number().integer().min(0).empty(''),
  MIN_APP_BUILD_ANDROID: Joi.number().integer().min(0).empty(''),
});
