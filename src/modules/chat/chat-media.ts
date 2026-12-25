import { resolve } from 'path';

/** Disk folder for the files of messages, served at `/uploads/`. */
export const CHAT_UPLOAD_DIR = './uploads';

/**
 * A file that `POST /chat/upload` stored. The folders inside `uploads`
 * (avatars, reels, car models) do not match: they belong to other features.
 */
const CHAT_FILE_URL =
  /^\/uploads\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[A-Za-z0-9]+)$/;

/** Where the file of a message is on disk, or null if it is not one of ours. */
export function chatFilePath(fileUrl: unknown): string | null {
  const name =
    typeof fileUrl === 'string' ? CHAT_FILE_URL.exec(fileUrl)?.[1] : undefined;
  return name ? resolve(CHAT_UPLOAD_DIR, name) : null;
}
