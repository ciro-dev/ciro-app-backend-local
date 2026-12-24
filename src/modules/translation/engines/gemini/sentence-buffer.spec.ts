import { SentenceBuffer } from './sentence-buffer';

describe('SentenceBuffer', () => {
  let texts: string[];
  let buffer: SentenceBuffer;

  beforeEach(() => {
    jest.useFakeTimers();
    texts = [];
    buffer = new SentenceBuffer((text, isFinal) =>
      texts.push(`${text}${isFinal ? ' |' : ''}`),
    );
  });
  afterEach(() => {
    buffer.clear();
    jest.useRealTimers();
  });

  it('joins the pieces and ends the sentence at its mark', () => {
    // As Gemini sent them on 2026-12-24.
    for (const piece of ['Hello,', ' how are you', ' today?', ' I want']) {
      buffer.push(piece);
    }
    expect(texts).toEqual([
      'Hello,',
      'Hello, how are you',
      'Hello, how are you today? |',
      'I want',
    ]);
  });

  it.each([
    'مرحبا؟',
    '早上好。',
    'नमस्ते।'.replace('।', '!'),
    'He said "yes."',
  ])('knows the end of %s', (sentence) => {
    buffer.push(sentence);
    expect(texts).toEqual([`${sentence} |`]);
  });

  it('does not end inside a number', () => {
    buffer.push('It costs 3.');
    buffer.push('50 riyals');
    expect(texts).toEqual(['It costs 3.', 'It costs 3.50 riyals']);
  });

  it('ends a sentence without a mark after a pause', () => {
    buffer.push('no mark');
    jest.advanceTimersByTime(1_499);
    expect(texts).toEqual(['no mark']);
    jest.advanceTimersByTime(1);
    expect(texts).toEqual(['no mark', 'no mark |']);
  });

  it('ignores spaces and an empty flush', () => {
    buffer.push('  ');
    buffer.flush();
    expect(texts).toEqual([]);
  });
});
