import type { TranslationConfig } from '../../translation.config';
import {
  fakeSpeechClient,
  type AudioContentRequest,
  type FakeSttStream,
  type StreamingConfigRequest,
  tone,
} from '../testing/fake-stt';
import { CaptionRecognizer } from './caption-recognizer';

describe('CaptionRecognizer', () => {
  const config: TranslationConfig = {
    idleGraceMs: 10_000,
    interimRatePerSec: 2,
    lowBalanceSeconds: 30,
    activationMinSeconds: 1,
    sttRotationLeadMs: 280_000,
    sttRotationOverlapMs: 1_500,
    primaryLanguage: 'en-US',
    candidateLanguages: ['ar-SA', 'fr-FR', 'es-ES'],
    workerRole: 'translation-worker',
  };

  let recognizer: CaptionRecognizer;
  let mockSttStreams: FakeSttStream[];
  let callbacks: { onRecognition: jest.Mock; onError: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers();
    callbacks = { onRecognition: jest.fn(), onError: jest.fn() };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function open(): void {
    const speech = fakeSpeechClient();
    mockSttStreams = speech.streams;
    recognizer = new CaptionRecognizer(speech.client, config, callbacks);
  }

  it('opens a single STT stream primed with the default primary language', () => {
    open();

    expect(mockSttStreams).toHaveLength(1);
    const writtenConfig = mockSttStreams[0]
      .written[0] as StreamingConfigRequest;
    expect(writtenConfig.streamingConfig.config.languageCode).toBe('en-US');
    expect(
      writtenConfig.streamingConfig.config.alternativeLanguageCodes,
    ).toEqual(['ar-SA', 'fr-FR', 'es-ES']);

    mockSttStreams[0].emit('data', {
      results: [
        {
          alternatives: [{ transcript: 'Hello' }],
          isFinal: false,
          languageCode: 'en-US',
        },
      ],
    });

    expect(callbacks.onRecognition).toHaveBeenCalledWith({
      text: 'Hello',
      isFinal: false,
      sourceLanguage: 'en-US',
    });
  });

  /** Sends 100 ms chunks at the speed of speech. */
  function say(level: number, chunks: number): void {
    for (let i = 0; i < chunks; i++) {
      recognizer.write(tone(100, level));
      jest.advanceTimersByTime(100);
    }
  }

  it('reports language_undetected 10 seconds after the first pause in the speech', () => {
    open();
    say(0, 200);
    say(5000, 30);
    say(0, 100);
    expect(callbacks.onError).not.toHaveBeenCalled();

    say(0, 20);
    expect(callbacks.onError).toHaveBeenCalledWith('language_undetected');
  });

  it('waits for the end of a long sentence, which Google recognizes as a whole', () => {
    open();
    say(5000, 250);
    say(0, 10);
    mockSttStreams[0].hear('a long sentence', true, 'ar-SA');
    say(0, 200);

    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onRecognition).toHaveBeenCalledTimes(1);
  });

  it('sends enough silence for Google to end the last sentence', () => {
    open();
    say(5000, 10);
    say(0, 50);

    const quietChunks = mockSttStreams[0].audio.length - 10;
    // Google needs 0.6 to 0.8 seconds. The rest is not sent, or paid for.
    expect(quietChunks).toBeGreaterThanOrEqual(10);
    expect(quietChunks).toBeLessThanOrEqual(16);
  });

  it('reports service_outage when the active stream errors', () => {
    open();

    mockSttStreams[0].emit('error', new Error('boom'));

    expect(callbacks.onError).toHaveBeenCalledWith('service_outage');
  });

  it('ends the stream on close (T030)', () => {
    open();

    recognizer.close();

    expect(mockSttStreams[0].end).toHaveBeenCalled();
    expect(mockSttStreams[0].cancel).toHaveBeenCalled();
  });

  describe('overlapping stream rotation (T031/T032)', () => {
    it('opens an overlapping stream primed from the language cache, then promotes it and suppresses the old stream', () => {
      open();

      // Lock the segment language to fr-FR via a final result, priming the cache.
      mockSttStreams[0].emit('data', {
        results: [
          {
            alternatives: [{ transcript: 'Bonjour' }],
            isFinal: true,
            languageCode: 'fr-FR',
          },
        ],
      });
      expect(callbacks.onRecognition).toHaveBeenCalledWith({
        text: 'Bonjour',
        isFinal: true,
        sourceLanguage: 'fr-FR',
      });

      // Just before the ~5-minute limit, a new overlapping stream is opened.
      jest.advanceTimersByTime(config.sttRotationLeadMs);
      expect(mockSttStreams).toHaveLength(2);

      const rotatedConfig = mockSttStreams[1]
        .written[0] as StreamingConfigRequest;
      expect(rotatedConfig.streamingConfig.config.languageCode).toBe('fr-FR');
      expect(
        rotatedConfig.streamingConfig.config.alternativeLanguageCodes,
      ).toEqual(['ar-SA', 'es-ES']);

      // During the overlap window, the new stream's results are suppressed (T032)...
      callbacks.onRecognition.mockClear();
      mockSttStreams[1].emit('data', {
        results: [
          {
            alternatives: [{ transcript: 'suppressed' }],
            isFinal: false,
            languageCode: 'fr-FR',
          },
        ],
      });
      expect(callbacks.onRecognition).not.toHaveBeenCalled();

      // ...while the old stream is still active.
      mockSttStreams[0].emit('data', {
        results: [
          {
            alternatives: [{ transcript: 'still old' }],
            isFinal: false,
            languageCode: 'fr-FR',
          },
        ],
      });
      expect(callbacks.onRecognition).toHaveBeenCalledWith({
        text: 'still old',
        isFinal: false,
        sourceLanguage: 'fr-FR',
      });

      // After the overlap window, the old stream is ended and suppressed...
      callbacks.onRecognition.mockClear();
      jest.advanceTimersByTime(config.sttRotationOverlapMs);

      expect(mockSttStreams[0].end).toHaveBeenCalled();
      expect(mockSttStreams[0].cancel).toHaveBeenCalled();

      mockSttStreams[0].emit('data', {
        results: [
          {
            alternatives: [{ transcript: 'late old' }],
            isFinal: false,
            languageCode: 'fr-FR',
          },
        ],
      });
      expect(callbacks.onRecognition).not.toHaveBeenCalled();

      // ...and the new stream is promoted, its results now reaching callbacks.
      mockSttStreams[1].emit('data', {
        results: [
          {
            alternatives: [{ transcript: 'new active' }],
            isFinal: false,
            languageCode: 'fr-FR',
          },
        ],
      });
      expect(callbacks.onRecognition).toHaveBeenCalledWith({
        text: 'new active',
        isFinal: false,
        sourceLanguage: 'fr-FR',
      });
    });

    it('feeds audio frames to both streams during the overlap window so none are dropped', () => {
      open();
      recognizer.write(Buffer.from([1, 2, 3]));
      expect(mockSttStreams[0].written).toHaveLength(2);
      expect(
        (mockSttStreams[0].written[1] as AudioContentRequest).audioContent,
      ).toEqual(Buffer.from([1, 2, 3]));

      jest.advanceTimersByTime(config.sttRotationLeadMs);
      expect(mockSttStreams).toHaveLength(2);

      recognizer.write(Buffer.from([4, 5, 6]));
      // Both the old (current) and new (overlapping) streams receive the frame.
      expect(
        (mockSttStreams[0].written[2] as AudioContentRequest).audioContent,
      ).toEqual(Buffer.from([4, 5, 6]));
      expect(
        (mockSttStreams[1].written[1] as AudioContentRequest).audioContent,
      ).toEqual(Buffer.from([4, 5, 6]));

      jest.advanceTimersByTime(config.sttRotationOverlapMs);

      recognizer.write(Buffer.from([7, 8, 9]));
      // Only the promoted stream receives further frames.
      expect(
        (mockSttStreams[1].written[2] as AudioContentRequest).audioContent,
      ).toEqual(Buffer.from([7, 8, 9]));
      expect(mockSttStreams[0].written).toHaveLength(3);
    });

    it('ends both streams if closed during an overlap window', () => {
      open();

      jest.advanceTimersByTime(config.sttRotationLeadMs);
      expect(mockSttStreams).toHaveLength(2);

      recognizer.close();

      expect(mockSttStreams[0].end).toHaveBeenCalled();
      expect(mockSttStreams[1].end).toHaveBeenCalled();
    });
  });
});
