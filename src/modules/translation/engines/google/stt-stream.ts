import type { protos, v1 } from '@google-cloud/speech';

type StreamingResponse =
  protos.google.cloud.speech.v1.IStreamingRecognizeResponse;
type StreamingResult =
  protos.google.cloud.speech.v1.IStreamingRecognitionResult;

/** Google's recommended rate, and the rate every engine gets. */
export const STT_SAMPLE_RATE_HZ = 16000;

export interface SttStreamHandlers {
  onResult(result: StreamingResult): void;
  onFailure(error: SttFailure): void;
  onEnd(): void;
}

export interface SttFailure {
  message: string;
  /**
   * gRPC OUT_OF_RANGE (11): "Audio Timeout Error: Long duration elapsed
   * without audio", because the speaker paused, or the ~5-minute limit of one
   * stream. Neither is a fault of the service.
   */
  isAudioTimeout: boolean;
}

/** One Google `StreamingRecognize` duplex stream. */
export interface SttStream {
  write(pcm: Buffer): void;
  /** No more audio. Google sends the last results, then ends the stream. */
  end(): void;
  /** Ends the stream now, without its last results. */
  cancel(): void;
}

export function openSttStream(
  client: v1.SpeechClient,
  languages: { primary: string; alternatives: string[] },
  on: SttStreamHandlers,
): SttStream {
  const stream = client._streamingRecognize();
  const fail = (code: number | null | undefined, message: string) =>
    on.onFailure({
      message,
      isAudioTimeout: code === 11 || message.includes('Audio Timeout'),
    });

  stream.on('data', (response: StreamingResponse) => {
    if (response.error) {
      fail(response.error.code, response.error.message ?? 'unknown error');
      return;
    }
    for (const result of response.results ?? []) on.onResult(result);
  });
  stream.on('error', (error: Error & { code?: number }) =>
    fail(error.code, error.message),
  );
  stream.on('end', () => on.onEnd());

  stream.write({
    streamingConfig: {
      config: {
        encoding: 'LINEAR16',
        sampleRateHertz: STT_SAMPLE_RATE_HZ,
        languageCode: languages.primary,
        ...(languages.alternatives.length > 0
          ? { alternativeLanguageCodes: languages.alternatives }
          : {}),
      },
      interimResults: true,
    },
  });

  return {
    write(pcm) {
      if (stream.destroyed || !stream.writable) return;
      stream.write({ audioContent: pcm });
    },
    end() {
      stream.end();
    },
    cancel() {
      try {
        stream.end();
        stream.cancel();
      } catch {
        // Stream may already be closed/errored — safe to ignore.
      }
    },
  };
}
