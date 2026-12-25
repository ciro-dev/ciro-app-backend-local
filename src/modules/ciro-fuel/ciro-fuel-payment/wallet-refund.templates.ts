import type { PushLocale } from '../../notifications/device-token.schema';

export const PUSH_WALLET_REFUND_COMPLETED = 'wallet.refund_completed';

/**
 * Sent once the whole balance is paid back. The amount is left out: a push
 * never shows the wallet balance.
 */
export function walletRefundCompleted(locale: PushLocale): {
  title: string;
  body: string;
} {
  return locale === 'en'
    ? {
        title: 'Your refund is done',
        body: 'Your Ciro wallet balance was refunded. You can now delete your account.',
      }
    : {
        title: 'تم استرداد رصيدك',
        body: 'تم استرداد رصيد محفظة سيرو. يمكنك الآن حذف حسابك.',
      };
}
