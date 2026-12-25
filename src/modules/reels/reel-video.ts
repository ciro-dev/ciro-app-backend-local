import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { open, unlink } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { promisify } from 'util';

const run = promisify(execFile);

/** A damaged or hostile file must not keep a process running. */
const TOOL_OPTIONS = { timeout: 30_000, killSignal: 'SIGKILL' } as const;

/** The ffmpeg reader for each kind of file that we accept. */
export type VideoContainer = 'mov' | 'matroska';

/** The boxes that an MP4 or QuickTime file can start with. */
const MP4_FIRST_BOXES = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'];

/**
 * Reads the container from the first bytes, or null when it is not one that we
 * accept. The mimetype comes from the sender, so it proves nothing. ffmpeg also
 * reads formats that open other files and addresses (playlists), so it gets
 * only files that passed this check, with the reader named by [VideoContainer].
 */
export async function videoContainerOf(
  videoPath: string,
): Promise<VideoContainer | null> {
  const file = await open(videoPath, 'r');
  try {
    const start = Buffer.alloc(8);
    const { bytesRead } = await file.read(start, 0, 8, 0);
    if (bytesRead < 8) return null;
    if (start.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
    return MP4_FIRST_BOXES.includes(start.toString('latin1', 4, 8))
      ? 'mov'
      : null;
  } finally {
    await file.close();
  }
}

/**
 * The length in seconds, or undefined when it cannot be read. MP4 files
 * normally carry it in `mvhd`. WebM files and MP4 files that are recorded in
 * fragments (`mvhd` says 0) need ffprobe.
 */
export async function videoDurationSeconds(
  videoPath: string,
  container: VideoContainer,
): Promise<number | undefined> {
  if (container === 'mov') {
    const seconds = await mp4DurationSeconds(videoPath);
    if (seconds) return seconds;
  }
  try {
    const { stdout } = await run(
      'ffprobe',
      [
        ...['-v', 'error', '-protocol_whitelist', 'file', '-f', container],
        ...['-show_entries', 'format=duration', '-of', 'csv=p=0'],
        videoPath,
      ],
      TOOL_OPTIONS,
    );
    const seconds = Number.parseFloat(stdout);
    return seconds > 0 ? seconds : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stream-copy remux that relocates the MP4 `moov` atom to the front of the
 * file (`+faststart`). A moov-at-end file forces a progressively-downloading
 * player to fetch the whole file before it can start decoding, which shows
 * up as heavy stutter on the *first* playback that vanishes once cached.
 *
 * The Flutter client already re-encodes with `+faststart`, so this is
 * defense-in-depth for any path that skips that (an older build, a direct
 * API call). `-c copy` means no re-encode: sub-second and lossless.
 *
 * Returns the name of the new file and deletes the old one. On any failure it
 * throws and leaves only the old file.
 */
export async function remuxFaststart(
  videoPath: string,
  container: VideoContainer,
): Promise<string> {
  const outputPath = join(dirname(videoPath), `${randomUUID()}.mp4`);
  try {
    await run(
      'ffmpeg',
      [
        ...['-nostdin', '-v', 'error'],
        ...['-protocol_whitelist', 'file', '-f', container, '-i', videoPath],
        ...['-c', 'copy', '-movflags', '+faststart', '-y', outputPath],
      ],
      TOOL_OPTIONS,
    );
  } catch (err) {
    await unlink(outputPath).catch(() => undefined);
    throw err;
  }
  await unlink(videoPath).catch(() => undefined);
  return basename(outputPath);
}

/**
 * Parse an ISO-BMFF (MP4/MOV) file's movie duration by walking top-level
 * boxes to `moov`, then its child `mvhd`. Returns seconds, or `undefined`
 * if the file has no readable `mvhd` (caller falls back).
 * Only small header/atom slices are read — never the whole file.
 */
async function mp4DurationSeconds(
  videoPath: string,
): Promise<number | undefined> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(videoPath, 'r');
    const { size: fileSize } = await fh.stat();

    // Read one box header at `offset`; returns its size/type/payload offset.
    const readBox = async (offset: number, end: number) => {
      if (offset + 8 > end) return null;
      const header = Buffer.alloc(8);
      await fh!.read(header, 0, 8, offset);
      let size = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let headerSize = 8;
      if (size === 1) {
        const large = Buffer.alloc(8);
        await fh!.read(large, 0, 8, offset + 8);
        size = large.readUInt32BE(0) * 2 ** 32 + large.readUInt32BE(4);
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset; // extends to EOF
      }
      if (size < headerSize) return null;
      return { size, type, payloadOffset: offset + headerSize };
    };

    const findMvhd = async (
      start: number,
      end: number,
    ): Promise<number | undefined> => {
      let offset = start;
      while (offset < end) {
        const box = await readBox(offset, end);
        if (!box) break;
        if (box.type === 'mvhd') {
          const buf = Buffer.alloc(32);
          await fh!.read(buf, 0, 32, box.payloadOffset);
          const version = buf.readUInt8(0);
          const timescale =
            version === 1 ? buf.readUInt32BE(20) : buf.readUInt32BE(12);
          const duration =
            version === 1
              ? buf.readUInt32BE(24) * 2 ** 32 + buf.readUInt32BE(28)
              : buf.readUInt32BE(16);
          return timescale > 0 ? duration / timescale : undefined;
        }
        if (box.type === 'moov') {
          const found = await findMvhd(box.payloadOffset, offset + box.size);
          if (found !== undefined) return found;
        }
        offset += box.size;
      }
      return undefined;
    };

    return await findMvhd(0, fileSize);
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}
