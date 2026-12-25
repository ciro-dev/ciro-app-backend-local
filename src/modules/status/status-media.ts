import { readdir, stat, unlink } from 'fs/promises';
import { basename, join, resolve } from 'path';

/**
 * Disk folder for the media of statuses. It is not inside `uploads`, which
 * everyone can read: only `GET /status/media/...` gives these files out.
 */
export const STATUS_UPLOAD_DIR = './private-uploads/status';

/** Where they were stored before, open to everyone. Only cleaned up now. */
const OLD_STATUS_UPLOAD_DIR = './uploads/status';

/** A status lives for 24 hours. The extra hour is for a slow upload. */
const MAX_FILE_AGE_MS = 25 * 60 * 60 * 1000;

/**
 * Where the media of a status is on disk, given its stored `mediaUrl`
 * (`/status/media/<statusId>/<file>`), or null without media. Uses only the
 * base name, so the result is always directly inside the status folder.
 */
export function statusFilePath(mediaUrl: string | undefined): string | null {
  const name = mediaUrl ? basename(mediaUrl) : '';
  if (!name || name === '.' || name === '..') return null;
  return resolve(STATUS_UPLOAD_DIR, name);
}

/**
 * Best-effort delete of a status's media file. A missing file must not stop
 * the status from being deleted.
 */
export async function removeStatusFile(
  mediaUrl: string | undefined,
): Promise<void> {
  const path = statusFilePath(mediaUrl);
  if (path) await unlink(path).catch(() => undefined);
}

/**
 * Deletes the files of expired statuses and returns how many. MongoDB removes
 * the expired statuses by itself, but it does not know about their files.
 */
export async function removeExpiredStatusFiles(
  now = Date.now(),
): Promise<number> {
  let removed = 0;
  for (const folder of [STATUS_UPLOAD_DIR, OLD_STATUS_UPLOAD_DIR]) {
    const names = await readdir(folder).catch(() => []);
    for (const name of names) {
      const path = join(folder, name);
      const file = await stat(path).catch(() => null);
      if (!file?.isFile() || now - file.mtimeMs < MAX_FILE_AGE_MS) continue;
      await unlink(path);
      removed++;
    }
  }
  return removed;
}
