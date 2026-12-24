import { createHash, X509Certificate } from 'crypto';
import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Environment,
  SignedDataVerifier,
  VerificationException,
  VerificationStatus,
} from '@apple/app-store-server-library';
import type { AppleConfig } from './apple.config';
import {
  APPLE_ROOT_CA_G3_SHA256,
  appleRootCertificates,
} from './apple-root-certificates';
import { AppStoreSignatureVerifier } from './apple-verifier';

// Only the signature check is faked: the enums and the exception are real.
jest.mock('@apple/app-store-server-library', () => {
  const actual = jest.requireActual<
    typeof import('@apple/app-store-server-library')
  >('@apple/app-store-server-library');
  return { ...actual, SignedDataVerifier: jest.fn() };
});

const VerifierClass = SignedDataVerifier as unknown as jest.Mock;

/** A JWS whose payload is `payload`; only the fake checks its signature. */
function jws(payload: unknown): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part(payload)}.signature`;
}

const TOKEN = '6F1C1B4E-9A0D-4D55-8B43-3D8F9F1F2A10';

describe('Apple Root CA - G3', () => {
  it('is the certificate whose fingerprint macOS trusts', () => {
    const [root] = appleRootCertificates();

    expect(createHash('sha256').update(root).digest('hex')).toBe(
      APPLE_ROOT_CA_G3_SHA256,
    );
    const certificate = new X509Certificate(root);
    expect(certificate.subject).toContain('CN=Apple Root CA - G3');
    expect(certificate.issuer).toBe(certificate.subject);
    expect(new Date(certificate.validTo).getUTCFullYear()).toBe(2039);
  });
});

describe('AppStoreSignatureVerifier', () => {
  let config: AppleConfig;
  let decodeTransaction: jest.Mock;
  let decodeNotification: jest.Mock;
  let verifier: AppStoreSignatureVerifier;

  const decoded = {
    transactionId: '2000000123',
    productId: 'minutes.60',
    appAccountToken: TOKEN,
    type: 'Consumable',
    quantity: 1,
    price: 14990,
    currency: 'SAR',
  };

  beforeEach(() => {
    VerifierClass.mockReset();
    decodeTransaction = jest.fn().mockResolvedValue(decoded);
    decodeNotification = jest.fn();
    VerifierClass.mockImplementation(() => ({
      verifyAndDecodeTransaction: decodeTransaction,
      verifyAndDecodeNotification: decodeNotification,
    }));
    config = {
      bundleId: 'com.example.app',
      appAppleId: 1234567890,
      sandboxUserIds: new Set(),
      production: true,
      problems: [],
    };
    verifier = new AppStoreSignatureVerifier(config);
  });

  describe('verifyTransaction', () => {
    it("checks a sandbox purchase with Apple's sandbox rules", async () => {
      const signed = jws({ environment: 'Sandbox' });

      await expect(verifier.verifyTransaction(signed)).resolves.toEqual({
        ...decoded,
        appAccountToken: TOKEN.toLowerCase(),
        environment: 'Sandbox',
        revocationDate: undefined,
        revocationType: undefined,
        revocationPercentage: undefined,
      });
      expect(VerifierClass).toHaveBeenCalledWith(
        appleRootCertificates(),
        true,
        Environment.SANDBOX,
        'com.example.app',
        1234567890,
      );
      expect(decodeTransaction).toHaveBeenCalledWith(signed);
    });

    it('checks a real purchase with the production rules, made once', async () => {
      await verifier.verifyTransaction(jws({ environment: 'Production' }));
      await verifier.verifyTransaction(jws({ environment: 'Production' }));

      expect(VerifierClass).toHaveBeenCalledTimes(1);
      expect(VerifierClass).toHaveBeenCalledWith(
        expect.any(Array),
        true,
        Environment.PRODUCTION,
        'com.example.app',
        1234567890,
      );
    });

    it.each(['Xcode', 'LocalTesting', undefined, 7])(
      'refuses a purchase from the %p environment, unchecked',
      async (environment) => {
        await expect(
          verifier.verifyTransaction(jws({ environment })),
        ).rejects.toThrow(
          new BadRequestException(
            'Only Production and Sandbox purchases are accepted',
          ),
        );
        expect(VerifierClass).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['not a JWS', 'abc'],
      ['a JWS with no payload', 'a..c'],
      ['a payload that is not JSON', 'a.bm90IGpzb24.c'],
      ['a payload that is a list', jws(['Sandbox'])],
    ])('refuses %s', async (_why, signed) => {
      await expect(verifier.verifyTransaction(signed)).rejects.toThrow(
        BadRequestException,
      );
      expect(decodeTransaction).not.toHaveBeenCalled();
    });

    it('answers 503 for a server with no bundle ID', async () => {
      delete config.bundleId;

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).rejects.toThrow(
        new ServiceUnavailableException(
          'Apple purchases are not set up on this server',
        ),
      );
    });

    it('answers 503 for a real purchase on a server with no app ID', async () => {
      delete config.appAppleId;

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Production' })),
      ).rejects.toThrow(ServiceUnavailableException);
      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).resolves.toMatchObject({ environment: 'Sandbox' });
    });

    it.each([
      VerificationStatus.VERIFICATION_FAILURE,
      VerificationStatus.INVALID_APP_IDENTIFIER,
      VerificationStatus.INVALID_ENVIRONMENT,
      VerificationStatus.INVALID_CERTIFICATE,
    ])('answers 400 when Apple’s library refuses it (%p)', async (status) => {
      decodeTransaction.mockRejectedValue(new VerificationException(status));

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).rejects.toThrow(
        new BadRequestException(
          `Apple's signature was refused (${VerificationStatus[status]})`,
        ),
      );
    });

    it("answers 503 when Apple's revocation check did not answer", async () => {
      decodeTransaction.mockRejectedValue(
        new VerificationException(
          VerificationStatus.RETRYABLE_VERIFICATION_FAILURE,
        ),
      );

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('passes on any other failure', async () => {
      const failure = new Error('bug');
      decodeTransaction.mockRejectedValue(failure);

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).rejects.toBe(failure);
    });

    it.each(['transactionId', 'productId'])(
      'refuses a transaction with no %s',
      async (field) => {
        decodeTransaction.mockResolvedValue({ ...decoded, [field]: '' });

        await expect(
          verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
        ).rejects.toThrow(BadRequestException);
      },
    );

    it('keeps what a refund changed', async () => {
      decodeTransaction.mockResolvedValue({
        ...decoded,
        revocationDate: 1766000000000,
        revocationType: 'REFUND_FULL',
        revocationPercentage: 100000,
      });

      await expect(
        verifier.verifyTransaction(jws({ environment: 'Sandbox' })),
      ).resolves.toMatchObject({
        revocationDate: 1766000000000,
        revocationType: 'REFUND_FULL',
        revocationPercentage: 100000,
      });
    });
  });

  describe('verifyNotification', () => {
    it('reads the type and the signed transaction', async () => {
      decodeNotification.mockResolvedValue({
        notificationType: 'REFUND',
        notificationUUID: 'n-1',
        data: { signedTransactionInfo: 'signed-transaction' },
      });
      const signed = jws({ data: { environment: 'Sandbox' } });

      await expect(verifier.verifyNotification(signed)).resolves.toEqual({
        notificationType: 'REFUND',
        subtype: undefined,
        notificationUUID: 'n-1',
        environment: 'Sandbox',
        signedTransactionInfo: 'signed-transaction',
      });
      expect(decodeNotification).toHaveBeenCalledWith(signed);
      expect(VerifierClass).toHaveBeenCalledWith(
        expect.any(Array),
        true,
        Environment.SANDBOX,
        'com.example.app',
        1234567890,
      );
    });

    it('finds the environment of a notification with a summary', async () => {
      decodeNotification.mockResolvedValue({
        notificationType: 'RENEWAL_EXTENSION',
        subtype: 'SUMMARY',
      });

      await expect(
        verifier.verifyNotification(
          jws({ summary: { environment: 'Production' } }),
        ),
      ).resolves.toMatchObject({
        notificationType: 'RENEWAL_EXTENSION',
        environment: 'Production',
        signedTransactionInfo: undefined,
      });
    });

    it('refuses a notification with no environment, or with no type', async () => {
      await expect(verifier.verifyNotification(jws({}))).rejects.toThrow(
        BadRequestException,
      );
      decodeNotification.mockResolvedValue({});
      await expect(
        verifier.verifyNotification(jws({ data: { environment: 'Sandbox' } })),
      ).rejects.toThrow('The Apple notification has no type');
    });
  });
});
