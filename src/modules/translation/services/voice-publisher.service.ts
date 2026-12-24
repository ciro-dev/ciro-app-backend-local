import { Injectable, Logger } from '@nestjs/common';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import type { RemoteParticipant, Room } from '@livekit/rtc-node';
import { isAudible } from '../engines/pcm';
import { LiveKitRtcProvider } from '../providers/livekit-rtc.provider';

/** What every engine produces: mono 24 kHz PCM. */
const SAMPLE_RATE_HZ = 24000;
const CHANNELS = 1;
const BYTES_PER_MS = 48;
/** 20 ms, the frame size of a call. */
const FRAME_BYTES = 20 * BYTES_PER_MS;
/** Audio LiveKit holds. Small, so that closing stops the voice at once. */
const SOURCE_QUEUE_MS = 200;
/**
 * With more than this waiting, silence between words is skipped. Gemini sends
 * silence without a break, so a delay would never go away again.
 */
const MAX_WAITING_MS = 300;
/** Repeats the removal, in case the server subscribed someone after it. */
const HIDE_AGAIN_MS = 1_000;

/** The app looks for this participant and mutes the speaker while it speaks. */
export function voiceIdentity(speakerId: string, language: string): string {
  return `translation-voice:${speakerId}:${language}`;
}

/** Speaks translations into a 1:1 call (Task 7). */
@Injectable()
export class VoicePublisherService {
  constructor(private readonly liveKitRtcProvider: LiveKitRtcProvider) {}

  /** The voice of one speaker in one language, for one listener. */
  create(
    roomId: string,
    speakerId: string,
    language: string,
    listenerId: string,
  ): PublishedVoice {
    return new PublishedVoice(
      this.liveKitRtcProvider,
      roomId,
      voiceIdentity(speakerId, language),
      listenerId,
    );
  }
}

/** One participant with one audio track. Only the listener receives it. */
export class PublishedVoice {
  private readonly logger = new Logger(PublishedVoice.name);
  private room?: Room;
  private source?: AudioSource;
  private trackSid?: string;
  private readonly waiting: Buffer[] = [];
  private waitingBytes = 0;
  private isPlaying = false;
  private closed = false;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly liveKitRtcProvider: LiveKitRtcProvider,
    private readonly roomId: string,
    readonly identity: string,
    readonly listenerId: string,
  ) {}

  /** Joins the room and publishes the track. */
  async open(): Promise<void> {
    const room = this.liveKitRtcProvider.createRoom();
    this.room = room;
    room.on(RoomEvent.ParticipantConnected, this.hideFrom);
    try {
      const token = await this.liveKitRtcProvider.createVoiceToken(
        this.roomId,
        this.identity,
      );
      await room.connect(
        this.liveKitRtcProvider.wsUrl,
        token,
        this.liveKitRtcProvider.connectOptions,
      );
      if (!room.localParticipant) throw new Error('No local participant');

      this.source = new AudioSource(SAMPLE_RATE_HZ, CHANNELS, SOURCE_QUEUE_MS);
      const publication = await room.localParticipant.publishTrack(
        LocalAudioTrack.createAudioTrack('translation-voice', this.source),
        new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
      );
      this.trackSid = publication.sid;
      for (const participant of room.remoteParticipants.values()) {
        this.hideFrom(participant);
      }
    } catch (error) {
      await this.close();
      throw error;
    }
    // Closed while it was joining.
    if (this.closed) await room.disconnect();
  }

  /** `pcm24k`: 16-bit mono PCM at 24 kHz. */
  play(pcm24k: Buffer): void {
    if (this.closed) return;
    const isLate = this.waitingBytes > MAX_WAITING_MS * BYTES_PER_MS;
    if (isLate && !isAudible(pcm24k)) return;
    this.waiting.push(pcm24k);
    this.waitingBytes += pcm24k.length;
    if (!this.isPlaying) void this.playWaiting();
  }

  /** Leaves the room at once. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.room?.off(RoomEvent.ParticipantConnected, this.hideFrom);
    this.source?.clearQueue();
    await this.room?.disconnect();
    await this.source?.close();
  }

  /**
   * The speaker must not hear their own words in another language. LiveKit
   * subscribes everyone by default, so everyone else is removed.
   */
  private readonly hideFrom = (participant: RemoteParticipant): void => {
    if (participant.identity === this.listenerId) return;
    const hide = () => {
      if (this.closed || !this.trackSid) return;
      this.liveKitRtcProvider
        .hideTrack(this.roomId, participant.identity, this.trackSid)
        .catch((error: unknown) => {
          this.logger.warn(
            `Could not hide ${this.identity} from ${participant.identity}: ${(error as Error).message}`,
          );
        });
    };
    hide();
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      hide();
    }, HIDE_AGAIN_MS);
    this.timers.add(timer);
  };

  private async playWaiting(): Promise<void> {
    this.isPlaying = true;
    try {
      let pcm: Buffer | undefined;
      while (this.source && (pcm = this.waiting.shift())) {
        for (let at = 0; at < pcm.length && !this.closed; at += FRAME_BYTES) {
          await this.source.captureFrame(
            frameOf(pcm.subarray(at, at + FRAME_BYTES)),
          );
        }
        this.waitingBytes -= pcm.length;
      }
    } catch (error) {
      if (!this.closed) {
        this.logger.warn(
          `${this.identity} could not play: ${(error as Error).message}`,
        );
      }
    } finally {
      this.isPlaying = false;
    }
  }
}

function frameOf(pcm: Buffer): AudioFrame {
  const samples = new Int16Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2);
  return new AudioFrame(samples, SAMPLE_RATE_HZ, CHANNELS, samples.length);
}
