import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';

/** A file under `/uploads`, with or without a server address before it. */
const UPLOAD_ADDRESS =
  /^(?:https?:\/\/[^/\s]+)?(\/uploads\/(?:[\w-]+\/)*[\w-]+\.\w+)$/i;

/** The same without an address, or empty. */
const UPLOAD_PATH_OR_EMPTY = /^(?:\/uploads\/(?:[\w-]+\/)*[\w-]+\.\w+)?$/;

/** The path of an uploaded file, without the server address, or null. */
export function ownUploadPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return UPLOAD_ADDRESS.exec(value)?.[1] ?? null;
}

/**
 * For every address of a picture or file that other people will open: it must
 * be a file on this server, or empty. Another website would see who opens it.
 * A full address is cut to its path, so it cannot lead anywhere else.
 */
export const IsOwnUpload = () =>
  applyDecorators(
    Transform(({ value }: { value: unknown }) => ownUploadPath(value) ?? value),
    Matches(UPLOAD_PATH_OR_EMPTY, {
      message: '$property must be a file that was uploaded to this server',
    }),
  );
