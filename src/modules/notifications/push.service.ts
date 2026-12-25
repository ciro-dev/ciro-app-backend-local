import { Injectable, OnModuleInit, Logger, Optional } from '@nestjs/common';
import {
  cert,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getMessaging, type TokenMessage } from 'firebase-admin/messaging';
import { DeviceTokensRepository } from './device-tokens.repository';
import { ApnsWatchClient } from './apns-watch.client';
import type { PushLocale } from './device-token.schema';
import {
  UserSettingsReader,
  type PushCategory,
} from '../users/settings/user-settings.reader';

export type PushAudience = 'phone' | 'watch' | 'all';
export type { PushCategory };

/**
 * 026 (contracts/push-notifications.md): a typed, localized push. Text is
 * rendered per device token in that token's locale.
 */
export interface PushMessage {
  /** `data.type`, e.g. `allowance.requestCreated`. */
  type: string;
  /** Extra `data` fields; values are stringified (FCM requires strings). */
  data?: Record<string, string | number | boolean | null | undefined>;
  render: (locale: PushLocale) => { title: string; body: string };
  /** iOS notification category (actionable notifications). */
  apnsCategory?: string;
  /** iOS `thread-id` and Android notification `tag`. */
  threadId?: string;
  /** Android notification channel. */
  androidChannelId?: string;
}

export function stringifyData(
  type: string,
  data: PushMessage['data'] = {},
): Record<string, string> {
  const out: Record<string, string> = { type };
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);

  /** Last watch refresh push per child, for the 2 s in-memory debounce. */
  private readonly lastWatchRefresh = new Map<string, number>();

  constructor(
    private readonly deviceTokensRepository: DeviceTokensRepository,
    // Optional so older tests and phone-only setups can build the service without it.
    @Optional() private readonly apnsWatch?: ApnsWatchClient,
    // The user's push switches (`/users/me/notification-settings`). Optional
    // for older tests: without it every push is sent.
    @Optional() private readonly settingsReader?: UserSettingsReader,
  ) {}

  /**
   * Whether [userId] has the [category] switch on. Only visible phone pushes
   * are gated; the watch's background refresh pushes never are.
   */
  async isPushEnabled(
    userId: string,
    category: PushCategory,
  ): Promise<boolean> {
    if (!this.settingsReader) return true;
    return this.settingsReader.pushEnabled(userId, category);
  }

  onModuleInit() {
    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!serviceAccountJson) {
      this.logger.warn(
        'FIREBASE_SERVICE_ACCOUNT not set — push notifications disabled',
      );
      return;
    }
    if (getApps().length > 0) return;
    initializeApp({
      credential: cert(JSON.parse(serviceAccountJson) as ServiceAccount),
    });
    this.logger.log('Firebase Admin initialised');
  }

  async sendPush(
    deviceToken: string,
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<void> {
    await this.deliver('plain', {
      token: deviceToken,
      notification: { title: payload.title, body: payload.body },
      data: payload.data ?? {},
    });
  }

  /**
   * Hands one message to Firebase. Forgets the token when the app is no longer
   * on that phone. Never throws and never logs the token: whoever has it could
   * be sent the notifications of this user.
   */
  private async deliver(kind: string, message: TokenMessage): Promise<void> {
    if (getApps().length === 0) return;
    try {
      await getMessaging().send(message);
    } catch (err) {
      const { code, message: reason } = err as Error & { code?: string };
      this.logger.warn(`Failed to send ${kind} push: ${reason}`);
      if (code !== 'messaging/registration-token-not-registered') return;
      await this.deviceTokensRepository
        .deleteToken(message.token)
        .catch((e: Error) =>
          this.logger.warn(`Could not delete an old token: ${e.message}`),
        );
    }
  }

  /**
   * 026: sends one typed message to every device of `userId`. `phone`
   * covers FCM tokens (`fcm`, `apns`); `apns-watch` tokens get only
   * background refresh pushes (see `sendWatchRefresh`). Never throws.
   *
   * The phone part is skipped when the user turned off [options.category]
   * (default `app`: allowance, family, Ciro Fuel and other app notices).
   */
  async sendToUser(
    userId: string,
    message: PushMessage,
    options: { audience: PushAudience; category?: PushCategory } = {
      audience: 'phone',
    },
  ): Promise<void> {
    let tokens;
    try {
      tokens = await this.deviceTokensRepository.getTokens(userId);
    } catch (err) {
      this.logger.warn(
        `sendToUser(${userId}) token lookup failed: ${(err as Error).message}`,
      );
      return;
    }
    const wantPhone =
      options.audience !== 'watch' &&
      (await this.isPushEnabled(userId, options.category ?? 'app'));
    const wantWatch =
      options.audience === 'watch' || options.audience === 'all';
    for (const doc of tokens) {
      if (doc.platform === 'apns-watch') {
        // The watch only ever gets background refresh pushes, never visible alerts.
        if (wantWatch) {
          await this.apnsWatch?.sendBackground(
            doc.token,
            this.watchPayload(message.data),
          );
        }
        continue;
      }
      if (wantPhone) await this.sendFcm(doc.token, message, doc.locale ?? 'ar');
    }
  }

  private watchPayload(
    data: PushMessage['data'] = {},
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {
      aps: { 'content-available': 1 },
      type: 'allowance.changed',
    };
    if (data.childId !== undefined && data.childId !== null)
      out.childId = String(data.childId);
    if (data.rev !== undefined && data.rev !== null) out.rev = String(data.rev);
    return out;
  }

  /**
   * 026 (R9): a background push that makes the child's watch refresh.
   * Debounced to one per child per 2 s window on this instance.
   */
  async sendWatchRefresh(
    childUserId: string,
    rev?: number,
    opts: { now?: number; force?: boolean } = {},
  ): Promise<void> {
    const now = opts.now ?? Date.now();
    const last = this.lastWatchRefresh.get(childUserId);
    if (!opts.force && last !== undefined && now - last < 2000) return;
    this.lastWatchRefresh.set(childUserId, now);
    if (this.lastWatchRefresh.size > 5000) {
      for (const [k, t] of this.lastWatchRefresh)
        if (now - t > 60_000) this.lastWatchRefresh.delete(k);
    }
    try {
      const tokens = await this.deviceTokensRepository.getTokens(childUserId);
      for (const doc of tokens) {
        if (doc.platform !== 'apns-watch') continue;
        await this.apnsWatch?.sendBackground(
          doc.token,
          this.watchPayload({
            childId: childUserId,
            ...(rev !== undefined ? { rev } : {}),
          }),
        );
      }
    } catch (err) {
      this.logger.warn(
        `sendWatchRefresh(${childUserId}) failed: ${(err as Error).message}`,
      );
    }
  }

  private async sendFcm(
    token: string,
    message: PushMessage,
    locale: PushLocale,
  ): Promise<void> {
    const { title, body } = message.render(locale);
    const aps: Record<string, unknown> = { sound: 'default' };
    if (message.apnsCategory) aps.category = message.apnsCategory;
    if (message.threadId) aps['thread-id'] = message.threadId;
    await this.deliver(message.type, {
      token,
      notification: { title, body },
      data: stringifyData(message.type, message.data),
      apns: { payload: { aps } },
      android: {
        notification: {
          channelId: message.androidChannelId ?? 'allowance',
          ...(message.threadId ? { tag: message.threadId } : {}),
        },
      },
    });
  }

  /**
   * A chat message push for a user with no socket in the foreground. The
   * app's background handler acknowledges it with
   * `POST /chat/messages/delivered`, using `chatRoomId` and `clientMessageId`
   * from `data`. `roomId` stays for older app builds.
   *
   * [senderName] is the push title; the caller passes the sender's name, or
   * their phone number when they have none.
   *
   * The handler only runs if the push wakes the app: iOS needs
   * `content-available: 1` (sent at priority 10, as it also shows an alert)
   * and Android needs high priority. iOS still throttles these, so the ack is
   * best effort; the app's reconnect sync covers what it misses.
   *
   * Not sent when the user turned off `messages`. The message then shows as
   * delivered only once the app reconnects and syncs.
   */
  async notifyOfflineUser(
    userId: string,
    message: {
      content: string;
      senderName?: string;
      roomId: string;
      clientMessageId?: string;
    },
  ): Promise<void> {
    if (getApps().length === 0) return;
    if (!(await this.isPushEnabled(userId, 'messages'))) return;
    const data: Record<string, string> = {
      roomId: message.roomId,
      chatRoomId: message.roomId,
    };
    if (message.clientMessageId) data.clientMessageId = message.clientMessageId;

    const tokens = await this.deviceTokensRepository.getTokens(userId);
    for (const doc of tokens) {
      // Watch tokens are raw APNs tokens, not FCM ones, and the watch shows
      // no chat messages.
      if (doc.platform === 'apns-watch') continue;
      await this.deliver('chat', {
        token: doc.token,
        notification: {
          title: message.senderName || 'New message',
          body: message.content || 'You have a new message',
        },
        data,
        apns: {
          headers: { 'apns-priority': '10' },
          payload: {
            // firebase-admin writes these as `content-available: 1` and
            // `thread-id`.
            aps: {
              contentAvailable: true,
              sound: 'default',
              threadId: message.roomId,
            },
          },
        },
        android: { priority: 'high' },
      });
    }
  }

  /** Not sent when the user turned off `status`. */
  async notifyStatusReaction(
    userId: string,
    message: { reactorName: string; statusId: string },
  ): Promise<void> {
    if (!(await this.isPushEnabled(userId, 'status'))) return;
    const tokens = await this.deviceTokensRepository.getTokens(userId);
    for (const doc of tokens) {
      // Watch tokens are raw APNs tokens, not FCM ones.
      if (doc.platform === 'apns-watch') continue;
      await this.sendPush(doc.token, {
        title: message.reactorName || 'Someone',
        body: 'loved your status',
        data: { type: 'statusReaction', statusId: message.statusId },
      });
    }
  }
}
