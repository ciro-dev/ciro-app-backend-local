import {
  PaymentHandler,
  PaymentHandlerRefusal,
  PaymentHandlerRegistry,
} from './payment-handler';

function handler(purpose: string): PaymentHandler {
  return {
    purpose,
    description: `Test ${purpose}`,
    canStart: jest.fn().mockResolvedValue(undefined),
    onPaid: jest.fn().mockResolvedValue(undefined),
  };
}

describe('PaymentHandlerRegistry', () => {
  let registry: PaymentHandlerRegistry;

  beforeEach(() => {
    registry = new PaymentHandlerRegistry();
  });

  it('keeps one handler per purpose', () => {
    const topUp = handler('wallet_top_up');
    const minutes = handler('translation_minutes');
    registry.register(topUp);
    registry.register(minutes);

    expect(registry.get('wallet_top_up')).toBe(topUp);
    expect(registry.get('translation_minutes')).toBe(minutes);
    expect(registry.get('other')).toBeUndefined();
    expect(registry.purposes()).toEqual([
      'wallet_top_up',
      'translation_minutes',
    ]);
  });

  it('refuses a second handler for the same purpose', () => {
    const first = handler('wallet_top_up');
    registry.register(first);

    expect(() => registry.register(handler('wallet_top_up'))).toThrow(
      'A payment handler is already registered for "wallet_top_up"',
    );
    expect(registry.get('wallet_top_up')).toBe(first);
  });

  it.each(['', 'Wallet_Top_Up', 'wallet-top-up', '1_purpose', 'top up'])(
    'refuses the purpose %p, which cannot name a setting',
    (purpose) => {
      expect(() => registry.register(handler(purpose))).toThrow(
        `Invalid payment purpose "${purpose}"`,
      );
      expect(registry.purposes()).toEqual([]);
    },
  );
});

describe('PaymentHandlerRefusal', () => {
  it('carries a code that says why crediting cannot succeed', () => {
    const refusal = new PaymentHandlerRefusal('ACCOUNT_FROZEN', 'frozen');

    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).toMatchObject({
      name: 'PaymentHandlerRefusal',
      code: 'ACCOUNT_FROZEN',
      message: 'frozen',
    });
  });
});
