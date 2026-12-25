import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { imageTypeOf } from './image-type';

describe('imageTypeOf', () => {
  let folder: string;

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'image-type-'));
  });

  afterAll(() => {
    rmSync(folder, { recursive: true });
  });

  const typeOf = (content: Buffer) => {
    const path = join(folder, 'file');
    writeFileSync(path, content);
    return imageTypeOf(path);
  };
  const bytes = (hex: string, text = '') =>
    Buffer.concat([
      Buffer.from(hex, 'hex'),
      Buffer.from(text, 'latin1'),
      Buffer.alloc(12),
    ]);

  it.each([
    ['image/jpeg', bytes('ffd8ffe000104a464946')],
    ['image/png', bytes('89504e470d0a1a0a')],
    ['image/gif', bytes('', 'GIF89a')],
    // The four bytes after RIFF are the size: here they hold a line break.
    ['image/webp', bytes('524946460a0d0a00', 'WEBPVP8 ')],
    ['image/heic', bytes('00000018', 'ftypheic')],
    ['image/heif', bytes('00000018', 'ftypmif1')],
    ['image/avif', bytes('00000018', 'ftypavif')],
  ])('knows %s', async (type, content) => {
    await expect(typeOf(content)).resolves.toBe(type);
  });

  it.each([
    ['a web page', Buffer.from('<!doctype html><title>Log in</title>')],
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')],
    ['a video', bytes('00000018', 'ftypisom')],
    ['a sound file', bytes('5249464624000000', 'WAVEfmt ')],
    ['almost nothing', Buffer.from('ffd8ff', 'hex')],
    ['nothing', Buffer.alloc(0)],
  ])('does not take %s for a picture', async (_name, content) => {
    await expect(typeOf(content)).resolves.toBeNull();
  });
});
