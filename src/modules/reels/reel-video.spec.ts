import { mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  remuxFaststart,
  videoContainerOf,
  videoDurationSeconds,
} from './reel-video';

type Done = (err: Error | null, out?: { stdout: string }) => void;
const mockTool = jest.fn<void, [string, string[], object, Done]>();
jest.mock('child_process', () => ({
  execFile: (tool: string, args: string[], options: object, done: Done) =>
    mockTool(tool, args, options, done),
}));

function box(type: string, content: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + content.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, content]);
}

function mp4(durationSeconds: number): Buffer {
  const movieHeader = Buffer.alloc(100);
  movieHeader.writeUInt32BE(1000, 12);
  movieHeader.writeUInt32BE(durationSeconds * 1000, 16);
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\x02\0', 'latin1')),
    box('moov', box('mvhd', movieHeader)),
  ]);
}

describe('reel video files', () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'reel-video-'));
    file = join(folder, 'upload.mp4');
    mockTool.mockReset();
  });
  afterEach(() => rm(folder, { recursive: true }));

  it.each([
    ['an MP4 file', mp4(1), 'mov'],
    ['a WebM file', Buffer.from('1a45dfa39f4286810142', 'hex'), 'matroska'],
    // ffmpeg would open every address in a playlist.
    ['a playlist', Buffer.from('#EXTM3U\nfile:///etc/passwd\n'), null],
    ['a web page', Buffer.from('<html><body>Login</body></html>'), null],
    ['a file with almost nothing in it', Buffer.from('abc'), null],
  ])('reads what %s is from its content', async (_name, content, expected) => {
    await writeFile(file, content);
    expect(await videoContainerOf(file)).toBe(expected);
  });

  it('reads the length of an MP4 file without starting a tool', async () => {
    await writeFile(file, mp4(42));
    expect(await videoDurationSeconds(file, 'mov')).toBe(42);
    expect(mockTool).not.toHaveBeenCalled();
  });

  it('asks ffprobe when the MP4 header says 0 seconds', async () => {
    await writeFile(file, mp4(0));
    mockTool.mockImplementation((_tool, _args, _options, done) =>
      done(null, { stdout: '95.5\n' }),
    );
    expect(await videoDurationSeconds(file, 'mov')).toBe(95.5);

    const [tool, args, options] = mockTool.mock.calls[0];
    expect(tool).toBe('ffprobe');
    // Local files only, with the reader that matches the content.
    expect(args.join(' ')).toContain('-protocol_whitelist file -f mov');
    expect(options).toMatchObject({ timeout: 30_000, killSignal: 'SIGKILL' });
  });

  it.each([
    ['says N/A', null, { stdout: 'N/A\n' }],
    ['fails', new Error('Invalid data'), undefined],
  ])('has no length when ffprobe %s', async (_name, err, out) => {
    await writeFile(file, 'x');
    mockTool.mockImplementation((_tool, _args, _options, done) =>
      done(err, out),
    );
    expect(await videoDurationSeconds(file, 'matroska')).toBeUndefined();
  });

  it('replaces the upload with the remuxed file', async () => {
    await writeFile(file, mp4(1));
    mockTool.mockImplementation((_tool, args, _options, done) => {
      void writeFile(args[args.length - 1], 'remuxed').then(() =>
        done(null, { stdout: '' }),
      );
    });
    const name = await remuxFaststart(file, 'mov');
    expect(await readdir(folder)).toEqual([name]);
    expect(mockTool.mock.calls[0][1].join(' ')).toContain(
      '-protocol_whitelist file -f mov -i ',
    );
  });

  it('keeps only the upload when the remux fails', async () => {
    await writeFile(file, mp4(1));
    mockTool.mockImplementation((_tool, args, _options, done) => {
      void writeFile(args[args.length - 1], 'half').then(() =>
        done(new Error('broken')),
      );
    });
    await expect(remuxFaststart(file, 'mov')).rejects.toThrow('broken');
    expect(await readdir(folder)).toEqual(['upload.mp4']);
  });
});
