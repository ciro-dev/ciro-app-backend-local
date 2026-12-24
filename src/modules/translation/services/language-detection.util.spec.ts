import { SegmentLanguageLock } from './language-detection.util';

describe('SegmentLanguageLock', () => {
  it('locks onto the first non-empty detected language', () => {
    const lock = new SegmentLanguageLock();

    expect(lock.onResult(undefined, false)).toBeNull();
    expect(lock.onResult('en-US', false)).toBe('en-US');
    // A different language mid-segment does not override the lock
    expect(lock.onResult('fr-FR', false)).toBe('en-US');
    expect(lock.current).toBe('en-US');
  });

  it('resets the lock on a segment boundary (isFinal result)', () => {
    const lock = new SegmentLanguageLock();

    lock.onResult('en-US', false);
    const finalLanguage = lock.onResult('en-US', true);

    expect(finalLanguage).toBe('en-US');
    expect(lock.current).toBeNull();

    // Next segment can lock onto a different language
    expect(lock.onResult('ar-SA', false)).toBe('ar-SA');
  });

  it('supports an explicit reset on silence/VAD boundary', () => {
    const lock = new SegmentLanguageLock();

    lock.onResult('en-US', false);
    lock.reset();

    expect(lock.current).toBeNull();
    expect(lock.onResult('fr-FR', false)).toBe('fr-FR');
  });
});
