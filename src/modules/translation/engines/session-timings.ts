import { SPEECH_LOUDNESS } from './google/silence-gate';
import { isAudible, loudness } from './pcm';

/**
 * Where response times start: at the start of each spoken sentence (calls), or
 * when the user releases the button (talk and translate).
 */
export type TimingMode = 'sentence' | 'stop';

/** Speech after a pause this long starts a new sentence. */
const SENTENCE_PAUSE_MS = 1_000;
const BYTES_PER_SECOND = 32_000;

/** Measures one session for its log line (Task 11). */
export class SessionTimings {
  private inputBytes = 0;
  private readonly languages = new Set<string>();
  /** The moment that response times are measured from. */
  private startedAt?: number;
  private lastSpeechAt = 0;
  private waitsForText = true;
  private waitsForAudio = true;
  private firstTextAt?: number;
  private firstAudioAt?: number;
  private readonly textTimes: number[] = [];
  private readonly audioTimes: number[] = [];

  constructor(private readonly mode: TimingMode) {}

  input(pcm16k: Buffer): void {
    this.inputBytes += pcm16k.length;
    if (this.mode !== 'sentence' || loudness(pcm16k) <= SPEECH_LOUDNESS) return;
    const now = Date.now();
    if (now - this.lastSpeechAt >= SENTENCE_PAUSE_MS) {
      this.startedAt = now;
      this.waitsForText = true;
      this.waitsForAudio = true;
    }
    this.lastSpeechAt = now;
  }

  inputEnded(): void {
    if (this.mode === 'stop') this.startedAt = Date.now();
  }

  heard(language: string | undefined): void {
    if (language) this.languages.add(language);
  }

  text(): void {
    this.firstTextAt ??= Date.now();
    if (this.mode !== 'sentence' || !this.waitsForText || !this.startedAt) {
      return;
    }
    this.waitsForText = false;
    this.textTimes.push(Date.now() - this.startedAt);
  }

  /** Counts the first audible word. Gemini's first packets are silence. */
  audio(pcm24k: Buffer): void {
    const isDone =
      this.mode === 'sentence' ? !this.waitsForAudio : this.firstAudioAt;
    if (isDone || !isAudible(pcm24k)) return;
    this.firstAudioAt ??= Date.now();
    this.waitsForAudio = false;
    if (this.mode === 'sentence' && this.startedAt) {
      this.audioTimes.push(Date.now() - this.startedAt);
    }
  }

  /**
   * In calls the times are medians over the sentences. In talk and translate a
   * negative time means it was there before the user released the button.
   */
  summary(sourceLanguage?: string) {
    const sinceStop = (at?: number) =>
      at && this.startedAt ? at - this.startedAt : null;
    const inSentences = this.mode === 'sentence';
    return {
      sourceLanguages: sourceLanguage ? [sourceLanguage] : [...this.languages],
      inputSeconds: Math.round((this.inputBytes / BYTES_PER_SECOND) * 10) / 10,
      timeToFirstTextMs: inSentences
        ? median(this.textTimes)
        : sinceStop(this.firstTextAt),
      timeToFirstAudioMs: inSentences
        ? median(this.audioTimes)
        : sinceStop(this.firstAudioAt),
      ...(inSentences ? { sentences: this.textTimes.length } : {}),
    };
  }
}

function median(times: number[]): number | null {
  if (times.length === 0) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}
