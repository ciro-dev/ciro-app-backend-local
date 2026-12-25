import { BadRequestException } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { imageTypeOf } from './image-type';

/** Pictures, video and sound: a browser may open these itself. */
const MEDIA_ENDINGS = [
  ...['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif'],
  ...['.mp4', '.m4v', '.mov', '.webm', '.3gp', '.mkv'],
  ...['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac', '.amr'],
];

/** Documents. A browser only downloads these. */
const DOCUMENT_ENDINGS = [
  ...['.pdf', '.txt', '.csv', '.rtf', '.zip'],
  ...['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'],
];

const STORED_ENDINGS = new Set([...MEDIA_ENDINGS, ...DOCUMENT_ENDINGS]);

/**
 * HTML, SVG and all other XML. A browser runs these as a part of our website,
 * so a stranger could put a false login page on our address.
 */
const WEB_PAGE_TYPE = /^text\/html$|[/+]xml$/i;

/** Whether a file under `/uploads` may be opened in the browser. */
export function isMediaFile(path: string): boolean {
  return MEDIA_ENDINGS.includes(extname(path).toLowerCase());
}

/**
 * The name an uploaded file gets on our disk. `/uploads` is served by ending,
 * so the ending must be one from our own list: every other file is `.bin`.
 */
export function storedFileName(file: Express.Multer.File): string {
  const ending = extname(file.originalname).toLowerCase();
  return `${randomUUID()}${STORED_ENDINGS.has(ending) ? ending : '.bin'}`;
}

/** Accepts one file of [types] into [folder], under a name that we choose. */
export function uploadOptions(options: {
  folder: string;
  types: RegExp;
  maxBytes: number;
}): MulterOptions {
  const { folder, types, maxBytes } = options;
  return {
    storage: diskStorage({
      destination: (_req, _file, cb) => {
        mkdirSync(folder, { recursive: true });
        cb(null, folder);
      },
      filename: (_req, file, cb) => cb(null, storedFileName(file)),
    }),
    limits: { files: 1, fileSize: maxBytes },
    fileFilter: (_req, file, cb) => {
      if (types.test(file.mimetype) && !WEB_PAGE_TYPE.test(file.mimetype)) {
        cb(null, true);
        return;
      }
      cb(
        new BadRequestException(`Unsupported file type: ${file.mimetype}`),
        false,
      );
    },
  };
}

/**
 * Throws 400, and deletes the file, when it was sent as a picture but is not
 * one. Other kinds of files pass.
 */
export async function requireRealPicture(
  file: Express.Multer.File,
): Promise<void> {
  if (!file.mimetype.startsWith('image/')) return;
  if (await imageTypeOf(file.path)) return;
  await unlink(file.path).catch(() => undefined);
  throw new BadRequestException('This file is not a supported picture.');
}
