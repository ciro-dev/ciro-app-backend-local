import { BadRequestException, Logger } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { diskStorage } from 'multer';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { basename, join } from 'path';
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
 * Best-effort delete of an uploaded avatar file, given its public path.
 * Ignores anything that is not under `/uploads/avatars/` (external URLs,
 * empty values), and uses only the base name, so a stored path can never
 * point the delete outside the avatar folder.
 */
export async function removeAvatarFile(publicPath: string): Promise<void> {
  if (!publicPath?.startsWith(AVATAR_PUBLIC_PREFIX)) return;
  const fileName = basename(publicPath);
  try {
    await unlink(join(AVATAR_UPLOAD_DIR, fileName));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn(
        `Could not delete avatar file ${fileName}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
