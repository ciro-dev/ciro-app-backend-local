import { Logger } from '@nestjs/common';
import type { v1 } from '@google-cloud/speech';
import { SegmentLanguageLock } from '../../services/language-detection.util';
import { LanguageWatch } from './language-watch';
import {
  LAST_RESULTS_TIMEOUT_MS,
  type Recognizer,
  type RecognizerCallbacks,
  type RecognizerConfig,
} from './recognizer';
import { SilenceGate } from './silence-gate';
import { openSttStream, type SttStream } from './stt-stream';

interface StreamHandle {
  stream: SttStream;
  /** While `true`, results/errors from this stream are ignored (overlap/old streams). */
  suppressed: boolean;
  onEnd?: () => void;
}

/**
 * Recognition for captions in calls, with auto language detection (FR-013).
 *
 * Google's `StreamingRecognize` enforces a ~5-minute single-stream limit.
 * Before that limit, this transparently rotates to a fresh stream primed with
 * the last detected language: the new stream overlaps with the old one for
 * `sttRotationOverlapMs` so no audio is dropped, while the overlap-window new
 * stream's results are suppressed to avoid duplicate captions (T031/T032).
 *
 * A pause long enough for Google's audio timeout is reported as
 * `language_undetected`: the app subscribes again by itself.
 */
export class CaptionRecognizer implements Recognizer {
  private readonly logger = new Logger(CaptionRecognizer.name);
  private readonly gate = new SilenceGate();
  private readonly languageWatch = new LanguageWatch(() =>
    this.on.onError('language_undetected'),
  );
  private readonly segmentLock = new SegmentLanguageLock();
  private lastLanguage?: string;
  private current: StreamHandle;
  /** Present only during the overlap window while rotating (T031). */
  private next?: StreamHandle;
  private rotationTimer?: NodeJS.Timeout;
  private overlapTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly client: v1.SpeechClient,
    private readonly config: RecognizerConfig,
    private readonly on: RecognizerCallbacks,
  ) {
    this.current = this.open();
    this.scheduleRotation();
  }

  write(pcm16k: Buffer): void {
    if (this.closed) return;
    for (const pcm of this.gate.push(pcm16k)) {
      this.current.stream.write(pcm);
      this.next?.stream.write(pcm);
    }
    this.languageWatch.listen(pcm16k, this.gate);
  }

  async end(): Promise<void> {
    if (this.closed) return;
    this.clearTimers();
    this.next?.stream.cancel();
    this.next = undefined;
    const { current } = this;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, LAST_RESULTS_TIMEOUT_MS);
      current.onEnd = () => {
        clearTimeout(timeout);
        resolve();
      };
      current.stream.end();
    });
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    for (const handle of [this.current, this.next]) {
      if (!handle) continue;
      this.stop(handle);
      handle.onEnd?.();
    }
  }

  private clearTimers(): void {
    clearTimeout(this.rotationTimer);
    clearTimeout(this.overlapTimer);
    this.languageWatch.stop();
  }

  private open(): StreamHandle {
    const primary = this.lastLanguage ?? this.config.primaryLanguage;
    const handle: StreamHandle = {
      suppressed: false,
      stream: openSttStream(
        this.client,
        {
          primary,
          alternatives: this.config.candidateLanguages.filter(
            (code) => code !== primary,
          ),
        },
        {
          onResult: (result) => {
            if (handle.suppressed) return;
            const text = result.alternatives?.[0]?.transcript;
            if (!text) return;

            const isFinal = !!result.isFinal;
            const sourceLanguage = this.segmentLock.onResult(
              result.languageCode ?? null,
              isFinal,
            );
            if (!sourceLanguage) return;

            this.languageWatch.stop();
            if (isFinal) this.lastLanguage = sourceLanguage;
            this.on.onRecognition({ text, isFinal, sourceLanguage });
          },
          onFailure: (error) => {
            if (handle.suppressed) return;
            this.languageWatch.stop();
            const reason = error.isAudioTimeout
              ? 'language_undetected'
              : 'service_outage';
            this.logger.warn(
              `Speech-to-Text error [${reason}]: ${error.message}`,
            );
            this.on.onError(reason);
            handle.onEnd?.();
          },
          onEnd: () => handle.onEnd?.(),
        },
      ),
    };
    return handle;
  }

  /** Schedules the next overlapping rotation, `sttRotationLeadMs` from now (T031). */
  private scheduleRotation(): void {
    this.rotationTimer = setTimeout(() => {
      this.next = this.open();
      this.next.suppressed = true;
      this.overlapTimer = setTimeout(
        () => this.completeRotation(),
        this.config.sttRotationOverlapMs,
      );
    }, this.config.sttRotationLeadMs);
  }

  /** Ends the overlap window: closes the old stream and promotes the new one (T031/T032). */
  private completeRotation(): void {
    if (!this.next) return;
    this.stop(this.current);
    this.current = this.next;
    this.current.suppressed = false;
    this.next = undefined;
    this.scheduleRotation();
  }

  private stop(handle: StreamHandle): void {
    handle.suppressed = true;
    handle.stream.cancel();
  }
}
