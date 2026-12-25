import { Injectable } from '@nestjs/common';
import { ApnsClient } from './apns.client';
import {
  isFirebasePlatform,
  type DeviceTokenDocument,
} from './device-token.schema';
import { DeviceTokensRepository } from './device-tokens.repository';
import { PushService, stringifyData } from './push.service';

/**
 * What a phone needs to show an incoming 1-to-1 call. The socket event
 * `incomingCall` and the push carry the same fields.
 */
export interface CallInvite {
  /**
   * The same everywhere. A phone can hear of one call from the socket and from
   * the push, and must show it once.
   */
  callId: string;
  /** The caller's phone number. The app answers and declines with it. */
  callerId: string;
  callerName: string;
  /** Empty when the caller hides the photo from this person. */
  callerAvatarUrl: string;
  isVideo: boolean;
  /** How long the phone rings, in milliseconds. */
  ringMs: number;
}

/** Why a phone stops ringing. */
export type CallStopReason =
  | 'caller_canceled'
  | 'caller_disconnected'
  | 'no_answer'
  | 'answered_elsewhere'
  | 'declined_elsewhere';

/**
 * Rings the phones of a user when the app is in the background or closed
 * (docs/calls.md). None of it is sent when the user turned off `calls` in the
 * notification settings.
 */
@Injectable()
export class CallPushService {
  constructor(
    private readonly deviceTokens: DeviceTokensRepository,
    private readonly push: PushService,
    private readonly apns: ApnsClient,
  ) {}

  /** Whether [userId] has a phone that a call can reach without a socket. */
  async canRing(userId: string): Promise<boolean> {
    return (await this.phonesOf(userId)).length > 0;
  }

  /** Rings every phone of [userId]. Returns whether one of them could be reached. */
  async ring(userId: string, invite: CallInvite): Promise<boolean> {
    const phones = await this.phonesOf(userId);
    const reached = await Promise.all(
      phones.map((phone) => this.ringPhone(phone, invite)),
    );
    return reached.includes(true);
  }

  /**
   * Makes the Android phones of [userId] stop ringing. A phone on which the
   * user already answered ignores it.
   *
   * An iPhone hears it from the socket, which the app opens when the call push
   * wakes it. A second push is not allowed there: iOS takes every one of them
   * for a new call.
   */
  async stopRinging(
    userId: string,
    callId: string,
    reason: CallStopReason,
  ): Promise<void> {
    const phones = await this.phonesOf(userId);
    await Promise.all(
      phones
        .filter((phone) => phone.platform === 'fcm')
        .map(({ token }) =>
          this.push.deliver('call end', {
            token,
            data: stringifyData('callCancelled', { callId, reason }),
            // After a minute the phone has stopped by itself.
            android: { priority: 'high', ttl: 60_000 },
          }),
        ),
    );
  }

  private async phonesOf(userId: string): Promise<DeviceTokenDocument[]> {
    if (!(await this.push.isPushEnabled(userId, 'calls'))) return [];
    const tokens = await this.deviceTokens.getTokens(userId);
    const iphones = this.apns.canRingPhones()
      ? tokens.filter((t) => t.platform === 'apns-voip')
      : [];
    const firebase = this.push.isReady()
      ? tokens.filter((t) => isFirebasePlatform(t.platform))
      : [];
    return [
      ...iphones,
      // An iPhone has two tokens, and one call push is enough. The Firebase one
      // is only for a user whose iPhones cannot ring.
      ...firebase.filter((t) => t.platform === 'fcm' || iphones.length === 0),
    ];
  }

  private async ringPhone(
    { platform, token, locale }: DeviceTokenDocument,
    invite: CallInvite,
  ): Promise<boolean> {
    if (platform === 'apns-voip') {
      const payload = { aps: {}, type: 'call', ...invite };
      return (await this.apns.sendCall(token, payload)) === 'sent';
    }
    const data = stringifyData('call', { ...invite });
    if (platform === 'fcm') {
      // Only data: the app itself shows the call screen, also when it is closed.
      return this.push.deliver('call', {
        token,
        data,
        android: { priority: 'high', ttl: invite.ringMs },
      });
    }
    return this.push.deliver('call', {
      token,
      data,
      notification: {
        title: invite.callerName,
        body: locale === 'en' ? 'Incoming call' : 'مكالمة واردة',
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-expiration': String(
            Math.floor((Date.now() + invite.ringMs) / 1000),
          ),
        },
        payload: { aps: { sound: 'default' } },
      },
    });
  }
}
