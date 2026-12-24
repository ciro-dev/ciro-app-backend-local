import { EventEmitter } from 'events';
import { RoomEvent, type AudioFrame } from '@livekit/rtc-node';
import { tone } from '../engines/testing/fake-stt';
import type { LiveKitRtcProvider } from '../providers/livekit-rtc.provider';
import { VoicePublisherService } from './voice-publisher.service';

const mockSource = {
  captured: [] as AudioFrame[],
  /** Set to make the source full: `captureFrame` waits, as LiveKit's does. */
  full: false,
  release: () => undefined as void,
  clearQueue: jest.fn(),
  close: jest.fn().mockResolvedValue(undefined),
};

jest.mock('@livekit/rtc-node', () => ({
  ...jest.requireActual<object>('@livekit/rtc-node'),
  AudioSource: jest.fn(() => ({
    clearQueue: mockSource.clearQueue,
    close: mockSource.close,
    captureFrame: async (frame: AudioFrame) => {
      if (mockSource.full) {
        await new Promise<void>((resolve) => (mockSource.release = resolve));
      }
      mockSource.captured.push(frame);
    },
  })),
  LocalAudioTrack: { createAudioTrack: jest.fn(() => 'track') },
}));

const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeRoom extends EventEmitter {
  readonly remoteParticipants = new Map(
    ['speaker', 'listener', 'translation-voice:listener:ar'].map((identity) => [
      identity,
      { identity },
    ]),
  );
  readonly localParticipant = {
    publishTrack: jest.fn().mockResolvedValue({ sid: 'TR_1' }),
  };
  readonly connect = jest.fn().mockResolvedValue(undefined);
  readonly disconnect = jest.fn().mockResolvedValue(undefined);
}

describe('VoicePublisherService', () => {
  let room: FakeRoom;
  let hideTrack: jest.Mock;
  let createVoiceToken: jest.Mock;
  let service: VoicePublisherService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSource.captured = [];
    mockSource.full = false;
    room = new FakeRoom();
    hideTrack = jest.fn().mockResolvedValue(undefined);
    createVoiceToken = jest.fn().mockResolvedValue('token');
    service = new VoicePublisherService({
      wsUrl: 'wss://livekit',
      connectOptions: { autoSubscribe: false },
      createRoom: () => room,
      createVoiceToken,
      hideTrack,
    } as unknown as LiveKitRtcProvider);
  });

  const create = () => service.create('room1', 'speaker', 'en', 'listener');

  it('joins as the participant the app looks for', async () => {
    const voice = create();
    await voice.open();
    expect(voice.identity).toBe('translation-voice:speaker:en');
    expect(createVoiceToken).toHaveBeenCalledWith('room1', voice.identity);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    await voice.close();
  });

  it('is received by the listener only, also when someone joins later', async () => {
    jest.useFakeTimers();
    try {
      const voice = create();
      await voice.open();
      const others = [
        ['room1', 'speaker', 'TR_1'],
        ['room1', 'translation-voice:listener:ar', 'TR_1'],
      ];
      expect(hideTrack.mock.calls).toEqual(others);
      // The server may subscribe someone just after the first removal.
      jest.advanceTimersByTime(1_000);
      expect(hideTrack.mock.calls).toEqual([...others, ...others]);

      hideTrack.mockClear();
      room.emit(RoomEvent.ParticipantConnected, { identity: 'listener' });
      room.emit(RoomEvent.ParticipantConnected, { identity: 'speaker' });
      expect(hideTrack.mock.calls).toEqual([['room1', 'speaker', 'TR_1']]);
      await voice.close();
      jest.advanceTimersByTime(1_000);
      expect(hideTrack).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('plays audio in order, in 20 ms frames at 24 kHz', async () => {
    const voice = create();
    await voice.open();
    voice.play(tone(50, 1000, 24));
    voice.play(tone(20, 2000, 24));
    await flush();
    expect(
      mockSource.captured.map((frame) => [
        frame.data[0],
        frame.samplesPerChannel,
        frame.sampleRate,
      ]),
    ).toEqual([
      [1000, 480, 24000],
      [1000, 480, 24000],
      [1000, 240, 24000],
      [2000, 480, 24000],
    ]);
    await voice.close();
  });

  it('catches up by skipping silence, never words', async () => {
    const voice = create();
    await voice.open();
    mockSource.full = true;
    voice.play(tone(400, 1000, 24));
    voice.play(tone(250, 0, 24));
    voice.play(tone(20, 2000, 24));
    mockSource.full = false;
    mockSource.release();
    await flush();
    expect(mockSource.captured).toHaveLength(21);
    expect(mockSource.captured[20].data[0]).toBe(2000);
    // On time again: silence between words is kept.
    voice.play(tone(20, 0, 24));
    await flush();
    expect(mockSource.captured).toHaveLength(22);
    await voice.close();
  });

  it('stops in the middle of a word when closed', async () => {
    const voice = create();
    await voice.open();
    mockSource.full = true;
    voice.play(tone(400, 1000, 24));
    await voice.close();
    mockSource.release();
    await flush();
    expect(mockSource.captured.length).toBeLessThanOrEqual(1);
    expect(mockSource.clearQueue).toHaveBeenCalled();
    expect(room.disconnect).toHaveBeenCalledTimes(1);
    voice.play(tone(20, 1000, 24));
    await voice.close();
    expect(room.disconnect).toHaveBeenCalledTimes(1);
  });

  it('leaves the room when it could not publish', async () => {
    room.localParticipant.publishTrack.mockRejectedValue(new Error('no'));
    await expect(create().open()).rejects.toThrow('no');
    expect(room.disconnect).toHaveBeenCalled();
  });

  it('leaves again when closed while it was joining', async () => {
    let connected: () => void = () => undefined;
    room.connect.mockReturnValue(
      new Promise<void>((resolve) => (connected = resolve)),
    );
    const voice = create();
    const opening = voice.open();
    await flush();
    await voice.close();
    connected();
    await opening;
    expect(room.disconnect).toHaveBeenCalledTimes(2);
  });
});
