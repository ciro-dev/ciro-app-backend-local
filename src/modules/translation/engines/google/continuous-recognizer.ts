import { Logger } from '@nestjs/common';
import type { v1 } from '@google-cloud/speech';
import { SegmentLanguageLock } from '../../services/language-detection.util';
import {
  LAST_RESULTS_TIMEOUT_MS,
  type Recognition,
  type Recognizer,
  type RecognizerCallbacks,
  type RecognizerConfig,
} from './recognizer';
import { LanguageWatch } from './language-watch';
import { SilenceGate } from './silence-gate';
import { openSttStream, type SttStream } from './stt-stream';

/** A pause this long is enough to change streams in. */
const PAUSE_MS = 500;
/** After this long without a pause to change streams in, change anyway. */
const MAX_WAIT_FOR_PAUSE_MS = 15_000;

interface Turn {
  stream: SttStream;
  segmentLock: SegmentLanguageLock;
  /** No more audio goes in. */
  ending: boolean;
  /** Every result has arrived. */
  finished: boolean;
  /** Results that wait until the streams before this one have finished. */
  held: Recognition[];
  /** The last interim text, until its final arrives. */
  pending?: Recognition;
  timer?: NodeJS.Timeout;
}

/**
 * Recognition whose text is spoken: talk and translate, and translated voice
 * in calls. A sentence lost between two streams would be missing from what the
 * listener hears, so nothing is dropped:
 *
 * - Before the ~5-minute limit, the change to a new stream waits for a pause.
 *   The old stream still delivers its last results, and the new stream's
 *   results wait for them.
 * - A long pause ends the stream quietly. The next word opens a new one.
 */
export class ContinuousRecognizer implements Recognizer {
  private readonly logger = new Logger(ContinuousRecognizer.name);
  private readonly gate = new SilenceGate();
  private readonly languageWatch = new LanguageWatch(() =>
    this.on.onError('language_undetected'),
  );
  /** Oldest first. Only the first one's results are passed on. */
  private readonly turns: Turn[] = [];
  private changeStreamAt = 0;
  private lastLanguage?: string;
  private onAllFinished?: () => void;
  private closed = false;

  /** `language` is a Speech-to-Text code. Without it, the language is detected. */
  constructor(
    private readonly client: v1.SpeechClient,
    private readonly config: RecognizerConfig,
    private readonly language: string | undefined,
    private readonly on: RecognizerCallbacks,
  ) {
    if (language) this.languageWatch.stop();
    this.open();
  }

  write(pcm16k: Buffer): void {
    if (this.closed || this.onAllFinished) return;

    const speech = this.gate.push(pcm16k);
    // While someone holds the talk button, quiet audio may be quiet speech.
    const audio = this.language ? [pcm16k] : speech;
    this.languageWatch.listen(pcm16k, this.gate);

    let turn = this.turns.at(-1);
    if (turn && !turn.ending && this.isTimeToChange()) this.endTurn(turn);
    if (audio.length === 0) return;

    turn = this.turns.at(-1);
    if (!turn || turn.ending) turn = this.open();
    for (const pcm of audio) turn.stream.write(pcm);
  }

  end(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.languageWatch.stop();
    return new Promise<void>((resolve) => {
      this.onAllFinished = resolve;
      const turn = this.turns.at(-1);
      if (turn && !turn.ending) this.endTurn(turn);
      if (this.turns.length === 0) resolve();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.languageWatch.stop();
    for (const turn of this.turns.splice(0)) {
      clearTimeout(turn.timer);
      turn.stream.cancel();
    }
    this.onAllFinished?.();
  }

  private isTimeToChange(): boolean {
    const late = Date.now() - this.changeStreamAt;
    return (
      late >= MAX_WAIT_FOR_PAUSE_MS ||
      (late >= 0 && this.gate.silentForMs >= PAUSE_MS)
    );
  }

  private open(): Turn {
    const primary =
      this.language ?? this.lastLanguage ?? this.config.primaryLanguage;
    const turn: Turn = {
      segmentLock: new SegmentLanguageLock(),
      ending: false,
      finished: false,
      held: [],
      stream: openSttStream(
        this.client,
        {
          primary,
          alternatives: this.language
            ? []
            : this.config.candidateLanguages.filter((code) => code !== primary),
        },
        {
          onResult: (result) => {
            const text = result.alternatives?.[0]?.transcript;
            if (this.closed || turn.finished || !text) return;
            const isFinal = !!result.isFinal;
            const sourceLanguage =
              this.language ??
              turn.segmentLock.onResult(result.languageCode ?? null, isFinal);
            if (!sourceLanguage) return;

            this.languageWatch.stop();
            this.lastLanguage = sourceLanguage;
            const recognition = { text, isFinal, sourceLanguage };
            if (turn === this.turns[0]) this.deliver(turn, recognition);
            else turn.held.push(recognition);
          },
          onFailure: (error) => {
            if (this.closed || turn.finished) return;
            // A timeout, or an error after the audio ended: keep what we have.
            if (error.isAudioTimeout || turn.ending) {
              this.finish(turn);
              return;
            }
            this.logger.warn(`Speech-to-Text error: ${error.message}`);
            this.on.onError('service_outage');
          },
          onEnd: () => this.finish(turn),
        },
      ),
    };
    this.turns.push(turn);
    this.changeStreamAt = Date.now() + this.config.sttRotationLeadMs;
    return turn;
  }

  private endTurn(turn: Turn): void {
    turn.ending = true;
    turn.timer = setTimeout(() => {
      turn.stream.cancel();
      this.finish(turn);
    }, LAST_RESULTS_TIMEOUT_MS);
    turn.stream.end();
  }

  private finish(turn: Turn): void {
    if (this.closed || turn.finished) return;
    clearTimeout(turn.timer);
    turn.ending = true;
    turn.finished = true;

    while (this.turns[0]?.finished) {
      const [first] = this.turns;
      for (const held of first.held.splice(0)) this.deliver(first, held);
      if (first.pending) {
        this.on.onRecognition({ ...first.pending, isFinal: true });
      }
      this.turns.shift();
      const next = this.turns[0];
      for (const held of next?.held.splice(0) ?? []) this.deliver(next, held);
    }
    if (this.turns.length === 0) this.onAllFinished?.();
  }

  private deliver(turn: Turn, recognition: Recognition): void {
    turn.pending = recognition.isFinal ? undefined : recognition;
    this.on.onRecognition(recognition);
  }
}
