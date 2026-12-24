import {
  BadRequestException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Environment,
  SignedDataVerifier,
  VerificationException,
  VerificationStatus,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import type { StoreEnvironment } from '../schemas/payment.schema';
import { APPLE_CONFIG, type AppleConfig } from './apple.config';
import { appleRootCertificates } from './apple-root-certificates';

export const APPLE_VERIFIER = Symbol('APPLE_VERIFIER');

/** A transaction Apple signed, with the fields this server reads. */
export interface AppleTransaction {
  transactionId: string;
  productId: string;
  environment: StoreEnvironment;
  /** The UUID the app passed when buying, lowercase. It names the user. */
  appAccountToken?: string;
  /** Such as 'Consumable'. */
  type?: string;
  quantity?: number;
  /** What Apple charged, in thousandths of `currency`. */
  price?: number;
  /** ISO 4217, such as SAR. */
  currency?: string;
  /** Set when Apple refunded or revoked it: milliseconds since 1970. */
  revocationDate?: number;
  /** Such as 'REFUND_FULL' or 'REFUND_PRORATED'. */
  revocationType?: string;
  /** How much Apple refunded, in thousandths of a percent: 100000 is all. */
  revocationPercentage?: number;
}

/** A notification Apple signed (App Store Server Notifications V2). */
export interface AppleNotification {
  /** Such as 'ONE_TIME_CHARGE', 'REFUND' or 'TEST'. */
  notificationType: string;
  subtype?: string;
  notificationUUID?: string;
  environment: StoreEnvironment;
  /** The transaction it is about, still signed. */
  signedTransactionInfo?: string;
}

/**
 * Checks what Apple signed. A refused signature throws 400. A check that
 * may pass later, such as when Apple's revocation service did not answer,
 * throws 503. Tests use a fake.
 */
export interface AppleVerifier {
  verifyTransaction(signedTransaction: string): Promise<AppleTransaction>;
  verifyNotification(signedPayload: string): Promise<AppleNotification>;
}

type Json = Record<string, unknown>;

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The payload of a JWS, read without checking it, to pick the verifier. */
function payloadOf(jws: string): Json {
  const parts = typeof jws === 'string' ? jws.split('.') : [];
  if (parts.length !== 3) {
    throw new BadRequestException('Send the signed data from Apple (a JWS)');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    payload = undefined;
  }
  if (!isJson(payload)) {
    throw new BadRequestException('The signed data from Apple cannot be read');
  }
  return payload;
}

/** Only purchases made with real money or in Apple's sandbox count. */
function environmentOf(value: unknown): StoreEnvironment {
  if (value === 'Production' || value === 'Sandbox') return value;
  throw new BadRequestException(
    'Only Production and Sandbox purchases are accepted',
  );
}

/** Where a notification says it ran, as the library reads it. */
function notificationEnvironment(payload: Json): unknown {
  for (const part of ['data', 'summary', 'appData', 'unclaimInfo']) {
    const section = payload[part];
    if (isJson(section)) return section.environment;
  }
  return undefined;
}

function toTransaction(
  decoded: JWSTransactionDecodedPayload,
  environment: StoreEnvironment,
): AppleTransaction {
  const { transactionId, productId } = decoded;
  if (typeof transactionId !== 'string' || !transactionId) {
    throw new BadRequestException('The Apple transaction has no transactionId');
  }
  if (typeof productId !== 'string' || !productId) {
    throw new BadRequestException('The Apple transaction has no productId');
  }
  return {
    transactionId,
    productId,
    environment,
    appAccountToken: decoded.appAccountToken?.toLowerCase(),
    type: decoded.type,
    quantity: decoded.quantity,
    price: decoded.price,
    currency: decoded.currency,
    revocationDate: decoded.revocationDate,
    revocationType: decoded.revocationType,
    revocationPercentage: decoded.revocationPercentage,
  };
}

/**
 * Verifies with Apple's library: the chain to Apple Root CA - G3, Apple's
 * revocation service, the bundle ID and the environment. One verifier per
 * environment, made when first needed.
 */
@Injectable()
export class AppStoreSignatureVerifier implements AppleVerifier {
  private readonly verifiers = new Map<StoreEnvironment, SignedDataVerifier>();

  constructor(@Inject(APPLE_CONFIG) private readonly config: AppleConfig) {}

  async verifyTransaction(
    signedTransaction: string,
  ): Promise<AppleTransaction> {
    const environment = environmentOf(payloadOf(signedTransaction).environment);
    const decoded = await this.check(() =>
      this.verifierFor(environment).verifyAndDecodeTransaction(
        signedTransaction,
      ),
    );
    return toTransaction(decoded, environment);
  }

  async verifyNotification(signedPayload: string): Promise<AppleNotification> {
    const environment = environmentOf(
      notificationEnvironment(payloadOf(signedPayload)),
    );
    const decoded = await this.check(() =>
      this.verifierFor(environment).verifyAndDecodeNotification(signedPayload),
    );
    if (!decoded.notificationType) {
      throw new BadRequestException('The Apple notification has no type');
    }
    return {
      notificationType: decoded.notificationType,
      subtype: decoded.subtype,
      notificationUUID: decoded.notificationUUID,
      environment,
      signedTransactionInfo: decoded.data?.signedTransactionInfo,
    };
  }

  private verifierFor(environment: StoreEnvironment): SignedDataVerifier {
    const existing = this.verifiers.get(environment);
    if (existing) return existing;
    const { bundleId, appAppleId } = this.config;
    if (!bundleId) {
      throw new ServiceUnavailableException(
        'Apple purchases are not set up on this server',
      );
    }
    if (environment === 'Production' && appAppleId === undefined) {
      throw new ServiceUnavailableException(
        'Production Apple purchases are not set up on this server',
      );
    }
    const verifier = new SignedDataVerifier(
      appleRootCertificates(),
      true,
      environment === 'Production'
        ? Environment.PRODUCTION
        : Environment.SANDBOX,
      bundleId,
      appAppleId,
    );
    this.verifiers.set(environment, verifier);
    return verifier;
  }

  private async check<T>(verify: () => Promise<T>): Promise<T> {
    try {
      return await verify();
    } catch (error) {
      if (!(error instanceof VerificationException)) throw error;
      const reason = VerificationStatus[error.status] ?? String(error.status);
      if (error.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
        throw new ServiceUnavailableException(
          `Apple's signature could not be checked now (${reason}); try again`,
        );
      }
      throw new BadRequestException(
        `Apple's signature was refused (${reason})`,
      );
    }
  }
}
