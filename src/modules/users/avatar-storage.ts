import { BadRequestException, Logger } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { diskStorage } from 'multer';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { basename, resolve } from 'path';
import { randomUUID } from 'crypto';

/** Disk folder for avatars, inside the statically served `./uploads`. */
export const AVATAR_UPLOAD_DIR = './uploads/avatars';

/** Public path prefix stored in `user.avatarUrl` for uploaded avatars. */
export const AVATAR_PUBLIC_PREFIX = '/uploads/avatars/';

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The file extension comes from the checked mimetype, never from the
 * client's file name: `/uploads` is served statically by extension, so a
 * name like `x.html` must not be stored.
 */
const AVATAR_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

export const avatarUploadOptions: MulterOptions = {
  storage: diskStorage({
    destination: (_req, _file, cb) => {
      mkdirSync(AVATAR_UPLOAD_DIR, { recursive: true });
      cb(null, AVATAR_UPLOAD_DIR);
    },
    filename: (_req, file, cb) => {
      cb(null, `${randomUUID()}${AVATAR_EXTENSIONS[file.mimetype]}`);
    },
  }),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (AVATAR_EXTENSIONS[file.mimetype]) {
      cb(null, true);
    } else {
      cb(
        new BadRequestException(
          `Unsupported image type: ${file.mimetype}. Use JPEG, PNG, WebP or HEIC.`,
        ),
        false,
      );
    }
  },
};

const logger = new Logger('AvatarStorage');

/**
 * Where an uploaded avatar is on disk, given its public path. Null for
 * anything that is not under `/uploads/avatars/` (external URLs, empty
 * values). Uses only the base name, so a stored path can never point outside
 * the avatar folder.
 */
export function avatarFilePath(publicPath: string | undefined): string | null {
  if (!publicPath?.startsWith(AVATAR_PUBLIC_PREFIX)) return null;
  return resolve(AVATAR_UPLOAD_DIR, basename(publicPath));
}

/** Best-effort delete of an uploaded avatar file, given its public path. */
export async function removeAvatarFile(
  publicPath: string | undefined,
): Promise<void> {
  const path = avatarFilePath(publicPath);
  if (!path) return;
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn(
        `Could not delete avatar file ${basename(path)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
