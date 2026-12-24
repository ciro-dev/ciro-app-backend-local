/**
 * Per-segment language lock state machine (R2 / FR-013a).
 *
 * Once a non-empty language is detected for the in-flight segment, it is
 * **locked** and returned for every subsequent result until a segment
 * boundary (`isFinal` result, or an explicit silence/VAD `reset()`) clears
 * it — allowing the next utterance to lock onto a different language.
 *
 * One instance is held per recognizer.
 */
export class SegmentLanguageLock {
  private locked: string | null = null;

  /**
   * Feeds one STT result into the state machine.
   * @returns the language locked for this segment, or `null` if nothing has
   *          been detected yet for the in-flight segment.
   */
  onResult(
    detectedLanguage: string | null | undefined,
    isFinal: boolean,
  ): string | null {
    if (!this.locked && detectedLanguage) {
      this.locked = detectedLanguage;
    }
    const lockedForThisResult = this.locked;
    if (isFinal) {
      this.locked = null;
    }
    return lockedForThisResult;
  }

  /** Explicit segment-boundary reset (e.g. VAD silence timeout) without a final result. */
  reset(): void {
    this.locked = null;
  }

  /** Currently locked language for the in-flight segment, if any. */
  get current(): string | null {
    return this.locked;
  }
}
