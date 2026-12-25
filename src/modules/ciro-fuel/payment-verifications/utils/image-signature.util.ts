import { imageTypeOf } from '../../../../common/files/image-type';

/** Verifies the file's magic bytes match the MIME type the client claimed. */
export async function hasValidImageSignature(
  path: string,
  mimetype: string,
): Promise<boolean> {
  return (await imageTypeOf(path)) === mimetype;
}
