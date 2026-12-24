import type { ConfigService } from '@nestjs/config';
import type { PreparePaymentInput } from '../payment-provider';
import type { PaymentDocument } from '../schemas/payment.schema';
import type { StoreAccountTokensRepository } from '../store-account-tokens.repository';
import { readAppleConfig, type AppleConfig } from './apple.config';
import { ApplePaymentProvider } from './apple.provider';

const TOKEN = '6f1c1b4e-9a0d-4d55-8b43-3d8f9f1f2a10';

function configOf(settings: Record<string, string>): AppleConfig {
  return readAppleConfig({
    get: (name: string) => settings[name],
  } as unknown as ConfigService);
}

describe('ApplePaymentProvider', () => {
  let tokenFor: jest.Mock;
  let provider: ApplePaymentProvider;
  const input: PreparePaymentInput = {
    userId: '507f1f77bcf86cd799439011',
    purpose: 'translation_minutes',
    referenceId: 'p1',
    amountHalalas: 1500,
    idempotencyKey: 'key',
    platform: 'ios',
    storeProductId: 'minutes.60',
    description: 'Ciro translation minutes',
  };

  beforeEach(() => {
    tokenFor = jest.fn().mockResolvedValue(TOKEN);
    provider = new ApplePaymentProvider(
      { tokenFor } as unknown as StoreAccountTokensRepository,
      configOf({ APPLE_BUNDLE_ID: 'com.example.app' }),
    );
  });

  it('serves iPhone only, through the App Store, and expires quietly', () => {
    expect(provider).toMatchObject({
      name: 'apple',
      platforms: ['ios'],
      store: 'apple',
      expiresQuietly: true,
      ledgerAccount: 'apple_clearing',
    });
  });

  it('gives the app the product and the user’s account token', async () => {
    await expect(provider.prepare(input)).resolves.toEqual({
      data: undefined,
      store: { productId: 'minutes.60', accountToken: TOKEN },
    });
    expect(tokenFor).toHaveBeenCalledWith('507f1f77bcf86cd799439011');
  });

  it('refuses a payment that names no Apple product', async () => {
    await expect(
      provider.prepare({ ...input, storeProductId: undefined }),
    ).rejects.toThrow(
      'A "translation_minutes" payment through Apple needs the Apple product it sells',
    );
    expect(tokenFor).not.toHaveBeenCalled();
  });

  it('waits for the store', async () => {
    await expect(provider.start()).resolves.toEqual({ kind: 'store' });
  });

  it.each([
    ['Production', 'apple_clearing'],
    ['Sandbox', 'simulation_funding'],
    [undefined, 'apple_clearing'],
  ])('posts %s money from %s', (storeEnvironment, account) => {
    expect(
      provider.ledgerAccountFor({
        storeEnvironment,
      } as unknown as PaymentDocument),
    ).toBe(account);
  });

  it('is ready only when its settings are', () => {
    expect(() => provider.assertReady()).not.toThrow();
    const unset = new ApplePaymentProvider(
      { tokenFor } as unknown as StoreAccountTokensRepository,
      configOf({ NODE_ENV: 'production', APPLE_BUNDLE_ID: 'com.example.app' }),
    );
    expect(() => unset.assertReady()).toThrow(
      'APPLE_APP_APPLE_ID is required in production',
    );
  });
});
