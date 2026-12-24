import { EventEmitter } from 'events';
import type { v1 } from '@google-cloud/speech';

export interface StreamingConfigRequest {
  streamingConfig: {
    config: {
      encoding: string;
      sampleRateHertz: number;
      languageCode: string;
      alternativeLanguageCodes?: string[];
    };
    interimResults: boolean;
  };
}

export interface AudioContentRequest {
  audioContent: Buffer;
}

/** Fake `gax.CancellableStream` for one `_streamingRecognize()` call. */
export class FakeSttStream extends EventEmitter {
  destroyed = false;
  writable = true;
  written: (StreamingConfigRequest | AudioContentRequest)[] = [];
  end = jest.fn(() => {
    this.writable = false;
  });
  cancel = jest.fn(() => {
    this.destroyed = true;
  });

  write(chunk: StreamingConfigRequest | AudioContentRequest): boolean {
    this.written.push(chunk);
    return true;
  }

  get config(): StreamingConfigRequest['streamingConfig']['config'] {
    return (this.written[0] as StreamingConfigRequest).streamingConfig.config;
  }

  get audio(): Buffer[] {
    return this.written
      .slice(1)
      .map((chunk) => (chunk as AudioContentRequest).audioContent);
  }

  /** Sends one recognition result. */
  hear(transcript: string, isFinal: boolean, languageCode?: string): void {
    this.emit('data', {
      results: [{ alternatives: [{ transcript }], isFinal, languageCode }],
    });
  }
}

/** A Speech-to-Text client that keeps the streams it opened. */
export function fakeSpeechClient() {
  const streams: FakeSttStream[] = [];
  const client = {
    _streamingRecognize: jest.fn(() => {
      const stream = new FakeSttStream();
      streams.push(stream);
      return stream;
    }),
  } as unknown as v1.SpeechClient;
  return { client, streams };
}

/** 16-bit PCM with every sample at `level`. */
export function tone(ms: number, level: number, samplesPerMs = 16): Buffer {
  const pcm = Buffer.alloc(ms * samplesPerMs * 2);
  for (let at = 0; at < pcm.length; at += 2) pcm.writeInt16LE(level, at);
  return pcm;
}
