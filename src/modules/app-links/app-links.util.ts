import { createHash } from 'crypto';

/**
 * Settings of the links that open the CiroChat app. Read from the env on each
 * call, not at import: `.env` is loaded after this file is imported.
 */
const DEFAULT_BASE_URL = 'https://cirochat.com';
/** `<Apple team ID>.<bundle ID>` of the iPhone app. */
const DEFAULT_IOS_APP_ID = 'TY73VN2JFG.com.cirochat.zooz.chinaparts';
const DEFAULT_ANDROID_PACKAGE_NAME = 'com.cirochat.app';

/** A code made by `profileCodeFor`. */
export const PROFILE_CODE_PATTERN = /^[0-9a-f]{10}$/;

/**
 * Ties a profile link to one user and one ciroId. When a user changes their
 * ciroId and someone else takes the old one, the code in the old QR code does
 * not match the new owner, so it opens nobody instead of the wrong person.
 */
export function profileCodeFor(userId: string, ciroId: string): string {
  return createHash('sha256')
    .update(`${userId}:${ciroId}`)
    .digest('hex')
    .slice(0, 10);
}

/**
 * The link a user's QR code holds, for example
 * `https://cirochat.com/u/ahmed_m/3f9a2b7c1d`. Changes with the ciroId.
 */
export function profileLinkFor(userId: string, ciroId: string): string {
  const base = process.env.APP_LINK_BASE_URL || DEFAULT_BASE_URL;
  const code = profileCodeFor(userId, ciroId);
  return `${base.replace(/\/+$/, '')}/u/${ciroId}/${code}`;
}

/** Body of `/.well-known/apple-app-site-association` (iOS Universal Links). */
export function appleAppSiteAssociation() {
  return {
    applinks: {
      details: [
        {
          appIDs: [process.env.IOS_APP_ID || DEFAULT_IOS_APP_ID],
          components: [{ '/': '/u/*' }, { '/': '/reels/*' }],
        },
      ],
    },
  };
}

/**
 * Body of `/.well-known/assetlinks.json` (Android App Links). Empty until
 * `ANDROID_CERT_SHA256` is set: Android cannot verify the app without it.
 */
export function androidAssetLinks() {
  const fingerprints = (process.env.ANDROID_CERT_SHA256 ?? '')
    .split(',')
    .map((fingerprint) => fingerprint.trim())
    .filter(Boolean);
  if (fingerprints.length === 0) return [];
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name:
          process.env.ANDROID_PACKAGE_NAME || DEFAULT_ANDROID_PACKAGE_NAME,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}
