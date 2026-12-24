import {
  Modality,
  type GoogleGenAI,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import { isAudible } from '../pcm';

/** 100 ms of 16-bit mono PCM at 16 kHz. */
export const CHUNK_BYTES = 3200;
export const CHUNK_MS = 100;
export const SILENT_CHUNK = Buffer.alloc(CHUNK_BYTES);

const CONNECT_TIMEOUT_MS = 10_000;
/** After this long without audible speech or new text, the output is complete. */
const OUTPUT_COMPLETE_MS = 2_500;
/** Longest wait for the last output. */
const MAX_DRAIN_MS = 60_000;

export interface LiveConnectionCallbacks {
  onInputText(text: string, language?: string): void;
  onOutputText(text: string): void;
  onAudio(pcm24k: Buffer): void;
  /** The server ends this connection soon. */
  onGoAway(timeLeftMs: number): void;
  /** The server ended the connection. Not called after {@link LiveConnection.close}. */
  onClosed(reason: string): void;
}

export interface LiveConnectionOptions {
  model: string;
  voice: string;
  targetLanguageCode: string;
}

/** One Gemini Live Translate connection. It has a single target language. */
export class LiveConnection {
  private session?: Session;
  private closed = false;
  private lastOutputAt = 0;

  private constructor(private readonly on: LiveConnectionCallbacks) {}

  /** Resolves when the model has accepted the setup. */
  static async open(
    client: GoogleGenAI,
    options: LiveConnectionOptions,
    on: LiveConnectionCallbacks,
  ): Promise<LiveConnection> {
    const connection = new LiveConnection(on);
    let refuse: (error: Error) => void = () => undefined;
    const refused = new Promise<never>((_, reject) => (refuse = reject));
    const timeout = setTimeout(
      () => refuse(new Error('Gemini did not answer in time')),
      CONNECT_TIMEOUT_MS,
    );

    const connecting = client.live.connect({
      model: options.model,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        translationConfig: {
          targetLanguageCode: options.targetLanguageCode,
          echoTargetLanguage: false,
        },
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } },
        },
      },
      callbacks: {
        onmessage: (message) => connection.handleMessage(message),
        // The close event follows, and it carries the reason.
        onerror: () => undefined,
        onclose: (event) => {
          const reason = `${event.code} ${event.reason}`.trim();
          refuse(new Error(`Gemini closed the connection: ${reason}`));
          connection.handleClose(reason);
        },
      },
    });

    try {
      connection.session = await Promise.race([connecting, refused]);
      return connection;
    } catch (error) {
      connection.closed = true;
      connecting.then(
        (session) => session.close(),
        () => undefined,
      );
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  send(chunk: Buffer): void {
    if (this.closed) return;
    this.session?.sendRealtimeInput({
      audio: {
        data: chunk.toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });
  }

  /**
   * Waits for the last output, then closes. Gemini sends audio without a
   * break, silence included, so this waits until nothing is audible. Silence
   * keeps going in, because the model stops when its input stops.
   */
  async drain(): Promise<void> {
    const start = Date.now();
    this.lastOutputAt = Math.max(this.lastOutputAt, start);
    while (
      !this.closed &&
      Date.now() - this.lastOutputAt < OUTPUT_COMPLETE_MS &&
      Date.now() - start < MAX_DRAIN_MS
    ) {
      this.send(SILENT_CHUNK);
      await new Promise((resolve) => setTimeout(resolve, CHUNK_MS));
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.session?.close();
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    // Before the setup was accepted, `open` rejects instead.
    if (this.session) this.on.onClosed(reason);
  }

  private handleMessage(message: LiveServerMessage): void {
    if (this.closed) return;
    const { serverContent: content, goAway } = message;

    const heard = content?.inputTranscription;
    if (heard?.text) this.on.onInputText(heard.text, heard.languageCode);

    const said = content?.outputTranscription;
    if (said?.text) {
      this.lastOutputAt = Date.now();
      this.on.onOutputText(said.text);
    }

    for (const part of content?.modelTurn?.parts ?? []) {
      if (!part.inlineData?.data) continue;
      const pcm24k = Buffer.from(part.inlineData.data, 'base64');
      if (isAudible(pcm24k)) this.lastOutputAt = Date.now();
      this.on.onAudio(pcm24k);
    }

    if (goAway) {
      // A duration such as `50s`.
      const seconds = Number.parseFloat(goAway.timeLeft ?? '');
      this.on.onGoAway((Number.isFinite(seconds) ? seconds : 0) * 1000);
    }
  }
}
