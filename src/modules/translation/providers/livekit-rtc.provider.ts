import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { Room, type RoomOptions } from '@livekit/rtc-node';

/**
 * Typed helper around `@livekit/rtc-node` for the translation agent.
 *
 * The agent joins a call's LiveKit room as a **hidden, non-publishing
 * participant** with `autoSubscribe: false` (R1) so it pulls zero audio
 * until `translation-manager.service.ts` selectively subscribes to a
 * specific speaker's track.
 */
@Injectable()
export class LiveKitRtcProvider {
  private roomService?: RoomServiceClient;

  constructor(private readonly configService: ConfigService) {}

  /** WebSocket URL of the LiveKit server (existing `LIVEKIT_WS_URL`). */
  get wsUrl(): string {
    return this.configService.get<string>('LIVEKIT_WS_URL') as string;
  }

  /** Connection options for the agent's room connection: no auto-subscribe (R1). */
  get connectOptions(): RoomOptions {
    return { autoSubscribe: false, dynacast: false };
  }

  /** Creates a new (unconnected) room handle for one translation pipeline. */
  createRoom(): Room {
    return new Room();
  }

  /**
   * Mints a join token for the hidden translation agent identity.
   * `canPublish: false` restricts audio/video track publishing.
   * `canPublishData: true` is required for `publishData()` — it is a separate
   * LiveKit grant from `canPublish` and must be set explicitly.
   */
  async createAgentToken(
    roomName: string,
    agentIdentity: string,
  ): Promise<string> {
    const token = this.createToken(agentIdentity);
    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: false,
      canPublishData: true,
      canSubscribe: true,
      hidden: true,
    });

    return token.toJwt();
  }

  /**
   * Mints a join token for the participant that speaks a translation. Unlike
   * the caption agent it is visible, because a hidden participant can't publish.
   */
  async createVoiceToken(roomName: string, identity: string): Promise<string> {
    const token = this.createToken(identity);
    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canPublishData: false,
      canSubscribe: false,
    });
    return token.toJwt();
  }

  /** Stops `identity` from receiving a track. */
  async hideTrack(
    roomName: string,
    identity: string,
    trackSid: string,
  ): Promise<void> {
    this.roomService ??= new RoomServiceClient(
      this.wsUrl,
      this.apiKey,
      this.apiSecret,
    );
    await this.roomService.updateSubscriptions(
      roomName,
      identity,
      [trackSid],
      false,
    );
  }

  private createToken(identity: string): AccessToken {
    return new AccessToken(this.apiKey, this.apiSecret, {
      identity,
      name: identity,
    });
  }

  private get apiKey(): string {
    return this.configService.get<string>('LIVEKIT_API_KEY') as string;
  }

  private get apiSecret(): string {
    return this.configService.get<string>('LIVEKIT_API_SECRET') as string;
  }
}
