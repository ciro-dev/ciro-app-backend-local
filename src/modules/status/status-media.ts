import { unlink } from 'fs/promises';
import { basename, join } from 'path';

/** Disk folder for the media of statuses. */
export const STATUS_UPLOAD_DIR = './uploads/status';

/**
 * Best-effort delete of a status's media file, given its `mediaUrl`
 * (`/status/media/<statusId>/<file>`). Uses only the base name, so a stored
 * value can never point the delete outside the folder. A missing file must
 * not stop the status from being deleted.
 */
export async function removeStatusFile(
  mediaUrl: string | undefined,
): Promise<void> {
  if (!mediaUrl) return;
  await unlink(join(STATUS_UPLOAD_DIR, basename(mediaUrl))).catch(
    () => undefined,
  );
}
