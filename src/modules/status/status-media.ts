import { unlink } from 'fs/promises';
import { basename, resolve } from 'path';

/** Disk folder for the media of statuses. */
export const STATUS_UPLOAD_DIR = './uploads/status';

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
