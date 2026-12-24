import { Injectable, Logger } from '@nestjs/common';
import { AudioStream, RoomEvent, TrackKind } from '@livekit/rtc-node';
import type {
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
} from '@livekit/rtc-node';
import { LiveKitRtcProvider } from '../providers/livekit-rtc.provider';

/** The audio that every engine gets: mono 16 kHz PCM. */
const SAMPLE_RATE_HZ = 16000;
const CHANNELS = 1;

/** How long to wait for the speaker's audio track to become available/subscribed. */
const SPEAKER_TRACK_TIMEOUT_MS = 15_000;

export interface SpeakerAudioCallbacks {
  /** 16-bit mono PCM at 16 kHz. */
  onAudio(pcm16k: Buffer): void;
  onSpeakerLeft(): void;
  /** The speaker's audio is back after {@link onSpeakerLeft}. */
  onSpeakerReturned(): void;
}

export interface SpeakerAudio {
  /** The agent's room connection. Captions are sent through it. */
  livekitRoom: Room;
  close(): Promise<void>;
}

/**
 * Joins a call's LiveKit room as a hidden, non-publishing agent and reads ONE
 * speaker's audio track (FR-003, FR-010).
 */
@Injectable()
export class SpeakerAudioService {
  constructor(private readonly liveKitRtcProvider: LiveKitRtcProvider) {}

  /**
   * `agentIdentity` must be unique in the room: LiveKit removes a participant
   * when another one joins with the same identity.
   */
  async open(
    roomId: string,
    speakerId: string,
    agentIdentity: string,
    on: SpeakerAudioCallbacks,
  ): Promise<SpeakerAudio> {
    const livekitRoom = this.liveKitRtcProvider.createRoom();
    const token = await this.liveKitRtcProvider.createAgentToken(
      roomId,
      agentIdentity,
    );
    await livekitRoom.connect(
      this.liveKitRtcProvider.wsUrl,
      token,
      this.liveKitRtcProvider.connectOptions,
    );

    const reader = new SpeakerTrackReader(livekitRoom, speakerId, on);
    const close = async () => {
      reader.close();
      await livekitRoom.disconnect();
    };
    try {
      await reader.start();
    } catch (error) {
      await close();
      throw error;
    }
    return { livekitRoom, close };
  }
}

/**
 * Reads the speaker's track for as long as the agent is in the room. A speaker
 * who loses the connection comes back with a new track, which is read as well.
 */
class SpeakerTrackReader {
  private readonly logger = new Logger(SpeakerTrackReader.name);
  /** Goes up with every track. Only the last one is read. */
  private trackNumber = 0;
  private speakerIsAway = false;
  private closed = false;
  private onFirstTrack?: () => void;

  constructor(
    private readonly room: Room,
    private readonly speakerId: string,
    private readonly on: SpeakerAudioCallbacks,
  ) {}

  async start(): Promise<void> {
    this.room.on(RoomEvent.TrackSubscribed, this.handleTrackSubscribed);
    this.room.on(RoomEvent.TrackPublished, this.handleTrackPublished);
    this.room.on(RoomEvent.ParticipantConnected, this.handleConnected);
    this.room.on(RoomEvent.ParticipantDisconnected, this.handleDisconnected);

    const publication = this.findPublication();
    if (publication?.track) {
      void this.read(publication.track as RemoteTrack);
      return;
    }
    if (publication && !publication.subscribed) publication.setSubscribed(true);

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () =>
          reject(
            new Error(
              `Timed out waiting for speaker ${this.speakerId}'s audio track`,
            ),
          ),
        SPEAKER_TRACK_TIMEOUT_MS,
      );
      this.onFirstTrack = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
  }

  close(): void {
    this.closed = true;
    this.room.off(RoomEvent.TrackSubscribed, this.handleTrackSubscribed);
    this.room.off(RoomEvent.TrackPublished, this.handleTrackPublished);
    this.room.off(RoomEvent.ParticipantConnected, this.handleConnected);
    this.room.off(RoomEvent.ParticipantDisconnected, this.handleDisconnected);
  }

  private readonly handleTrackSubscribed = (
    track: RemoteTrack,
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    if (!this.isSpeakerAudio(publication, participant)) return;
    this.onFirstTrack?.();
    void this.read(track);
  };

  private readonly handleTrackPublished = (
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    if (this.isSpeakerAudio(publication, participant)) {
      publication.setSubscribed(true);
    }
  };

  private readonly handleConnected = (participant: RemoteParticipant): void => {
    if (participant.identity !== this.speakerId) return;
    const publication = this.findPublication();
    if (publication && !publication.subscribed) publication.setSubscribed(true);
  };

  private readonly handleDisconnected = (
    participant: RemoteParticipant,
  ): void => {
    if (participant.identity !== this.speakerId) return;
    this.speakerIsAway = true;
    this.on.onSpeakerLeft();
  };

  private isSpeakerAudio(
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): boolean {
    return (
      participant.identity === this.speakerId &&
      publication.kind === TrackKind.KIND_AUDIO
    );
  }

  private findPublication(): RemoteTrackPublication | undefined {
    const participant = this.room.remoteParticipants.get(this.speakerId);
    if (!participant) return undefined;
    return [...participant.trackPublications.values()].find(
      (publication) => publication.kind === TrackKind.KIND_AUDIO,
    );
  }

  private async read(track: RemoteTrack): Promise<void> {
    const number = ++this.trackNumber;
    if (this.speakerIsAway) {
      this.speakerIsAway = false;
      this.on.onSpeakerReturned();
    }
    try {
      const frames = new AudioStream(track, SAMPLE_RATE_HZ, CHANNELS);
      for await (const { data } of frames) {
        if (this.closed || number !== this.trackNumber) break;
        this.on.onAudio(
          Buffer.from(data.buffer, data.byteOffset, data.byteLength),
        );
      }
    } catch (error) {
      this.logger.error(
        `Reading the audio of speaker ${this.speakerId} stopped: ${(error as Error).message}`,
      );
    }
  }
}
