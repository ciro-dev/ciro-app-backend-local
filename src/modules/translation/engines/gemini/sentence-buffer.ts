/** Without new text for this long, what was said so far is a sentence. */
const SENTENCE_PAUSE_MS = 1_500;

/** A full stop after a digit may be inside a number, so it doesn't count. */
const SENTENCE_END = /(?:[!?؟。！？۔]|[^\d\s.]\.)["'”’»)]*\s*$/u;

/**
 * Gemini sends text in small pieces and doesn't say where a sentence ends.
 * This joins the pieces and finds the ends.
 */
export class SentenceBuffer {
  private text = '';
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly onText: (text: string, isFinal: boolean) => void,
  ) {}

  /** True while a sentence has started and not ended. */
  get isOpen(): boolean {
    return this.text.trim() !== '';
  }

  push(piece: string): void {
    clearTimeout(this.timer);
    this.text += piece;
    if (!this.isOpen) return;
    if (SENTENCE_END.test(this.text)) {
      this.flush();
      return;
    }
    this.onText(this.text.trim(), false);
    this.timer = setTimeout(() => this.flush(), SENTENCE_PAUSE_MS);
  }

  /** Ends the sentence now. */
  flush(): void {
    clearTimeout(this.timer);
    const text = this.text.trim();
    this.text = '';
    if (text) this.onText(text, true);
  }

  /** Forgets the sentence. */
  clear(): void {
    clearTimeout(this.timer);
    this.text = '';
  }
}
