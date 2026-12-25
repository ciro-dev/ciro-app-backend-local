import { open } from 'fs/promises';

/** The kind of HEIF file, written at byte 8 after `ftyp`. */
const HEIF_BRANDS: Record<string, string> = {
  heic: 'image/heic',
  heix: 'image/heic',
  hevc: 'image/heic',
  hevx: 'image/heic',
  heim: 'image/heic',
  heis: 'image/heic',
  mif1: 'image/heif',
  msf1: 'image/heif',
  avif: 'image/avif',
  avis: 'image/avif',
};

/**
 * The type of a picture, read from its first bytes, or null when the file is
 * not a picture that phones make or show. The type and the name that come
 * with an upload are written by the sender and prove nothing.
 */
export async function imageTypeOf(path: string): Promise<string | null> {
  const file = await open(path, 'r');
  try {
    const start = Buffer.alloc(12);
    const { bytesRead } = await file.read(start, 0, 12, 0);
    if (bytesRead < 12) return null;

    const hex = start.toString('hex');
    if (hex.startsWith('ffd8ff')) return 'image/jpeg';
    if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
    const text = start.toString('latin1');
    if (/^GIF8[79]a/.test(text)) return 'image/gif';
    if (/^RIFF.{4}WEBP$/s.test(text)) return 'image/webp';
    if (text.slice(4, 8) === 'ftyp') return HEIF_BRANDS[text.slice(8)] ?? null;
    return null;
  } finally {
    await file.close();
  }
}
