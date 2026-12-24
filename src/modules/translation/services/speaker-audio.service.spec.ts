import { EventEmitter } from 'events';
import { RoomEvent, TrackKind } from '@livekit/rtc-node';
import type { LiveKitRtcProvider } from '../providers/livekit-rtc.provider';
import { SpeakerAudioService } from './speaker-audio.service';

/** The frames of a fake track. */
class FakeTrack extends EventEmitter {
  private readonly frames: Int16Array[] = [];
  private wake?: () => void;
  private ended = false;

  send(...samples: number[]): void {
    this.frames.push(new Int16Array(samples));
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *read() {
    for (;;) {
      const data = this.frames.shift();
      if (data) yield { data };
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

jest.mock('@livekit/rtc-node', () => ({
  ...jest.requireActual<object>('@livekit/rtc-node'),
  AudioStream: jest.fn((track: { read: () => object }) => track.read()),
}));

const flush = () => new Promise((resolve) => setImmediate(resolve));

const publicationOf = (track?: FakeTrack, kind = TrackKind.KIND_AUDIO) => ({
  kind,
  track,
  subscribed: track !== undefined,
  setSubscribed: jest.fn(),
});

class FakeRoom extends EventEmitter {
  readonly remoteParticipants = new Map<string, object>();
  readonly connect = jest.fn().mockResolvedValue(undefined);
  readonly disconnect = jest.fn().mockResolvedValue(undefined);

  join(identity: string, ...publications: object[]) {
    const participant = {
      identity,
      trackPublications: new Map(publications.map((p, i) => [String(i), p])),
    };
    this.remoteParticipants.set(identity, participant);
    return participant;
  }
}

describe('SpeakerAudioService', () => {
  let room: FakeRoom;
  let service: SpeakerAudioService;
  let on: Record<
    'onAudio' | 'onSpeakerLeft' | 'onSpeakerReturned',
    jest.Mock<void, [Buffer?]>
  >;

  beforeEach(() => {
    room = new FakeRoom();
    service = new SpeakerAudioService({
      wsUrl: 'wss://livekit',
      connectOptions: { autoSubscribe: false },
      createRoom: () => room,
      createAgentToken: (roomId: string, identity: string) =>
        Promise.resolve(`token ${roomId} ${identity}`),
    } as unknown as LiveKitRtcProvider);
    on = {
      onAudio: jest.fn(),
      onSpeakerLeft: jest.fn(),
      onSpeakerReturned: jest.fn(),
    };
  });

  const open = () => service.open('room1', 'speaker', 'agent', on);
  const heard = () => on.onAudio.mock.calls.map(([pcm]) => pcm?.readInt16LE(0));

  it('reads the track of a speaker who is already there', async () => {
    const track = new FakeTrack();
    room.join('someone else', publicationOf(new FakeTrack()));
    room.join('speaker', publicationOf(track));
    const audio = await open();

    expect(room.connect).toHaveBeenCalledWith(
      'wss://livekit',
      'token room1 agent',
      { autoSubscribe: false },
    );
    expect(audio.livekitRoom).toBe(room);
    track.send(7, 8);
    await flush();
    expect(heard()).toEqual([7]);
    expect(on.onAudio.mock.calls[0][0]).toHaveLength(4);
  });

  it('asks for the audio only, and waits for it', async () => {
    const video = publicationOf(undefined, TrackKind.KIND_VIDEO);
    const mic = publicationOf();
    const speaker = room.join('speaker', video, mic);
    const opening = open();
    await flush();
    expect(mic.setSubscribed).toHaveBeenCalledWith(true);
    expect(video.setSubscribed).not.toHaveBeenCalled();

    const track = new FakeTrack();
    room.emit(RoomEvent.TrackSubscribed, track, mic, speaker);
    await opening;
    track.send(1);
    await flush();
    expect(heard()).toEqual([1]);
  });

  it('waits for a speaker who has not joined yet, and ignores others', async () => {
    const opening = open();
    await flush();
    const mic = publicationOf();
    const otherMic = publicationOf();
    room.emit(RoomEvent.TrackPublished, otherMic, { identity: 'listener' });
    room.emit(RoomEvent.TrackPublished, mic, { identity: 'speaker' });
    expect(otherMic.setSubscribed).not.toHaveBeenCalled();
    expect(mic.setSubscribed).toHaveBeenCalledWith(true);
    room.emit(RoomEvent.TrackSubscribed, new FakeTrack(), mic, {
      identity: 'speaker',
    });
    await expect(opening).resolves.toBeDefined();
  });

  it('goes on with the new track of a speaker who reconnects', async () => {
    const first = new FakeTrack();
    room.join('speaker', publicationOf(first));
    await open();

    room.emit(RoomEvent.ParticipantDisconnected, { identity: 'listener' });
    expect(on.onSpeakerLeft).not.toHaveBeenCalled();
    room.emit(RoomEvent.ParticipantDisconnected, { identity: 'speaker' });
    expect(on.onSpeakerLeft).toHaveBeenCalledTimes(1);

    const mic = publicationOf();
    const speaker = room.join('speaker', mic);
    room.emit(RoomEvent.ParticipantConnected, speaker);
    expect(mic.setSubscribed).toHaveBeenCalledWith(true);
    const second = new FakeTrack();
    room.emit(RoomEvent.TrackSubscribed, second, mic, speaker);
    expect(on.onSpeakerReturned).toHaveBeenCalledTimes(1);

    first.send(1);
    second.send(2);
    await flush();
    expect(heard()).toEqual([2]);
  });

  it('leaves the room when no audio comes in 15 seconds', async () => {
    jest.useFakeTimers();
    try {
      const opening = expect(open()).rejects.toThrow('Timed out waiting');
      await jest.advanceTimersByTimeAsync(15_000);
      await opening;
      expect(room.disconnect).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('is silent after close', async () => {
    const track = new FakeTrack();
    room.join('speaker', publicationOf(track));
    const audio = await open();
    await audio.close();
    track.send(1);
    room.emit(RoomEvent.ParticipantDisconnected, { identity: 'speaker' });
    await flush();
    expect(on.onAudio).not.toHaveBeenCalled();
    expect(on.onSpeakerLeft).not.toHaveBeenCalled();
    expect(room.disconnect).toHaveBeenCalled();
  });
});
