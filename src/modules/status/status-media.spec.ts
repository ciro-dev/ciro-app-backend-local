import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'fs';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeExpiredStatusFiles } from './status-media';

const HOUR_MS = 60 * 60 * 1000;

describe('removeExpiredStatusFiles', () => {
  const now = Date.now();
  let before: string;
  let folder: string;

  beforeEach(() => {
    before = process.cwd();
    folder = mkdtempSync(join(tmpdir(), 'status-media-'));
    process.chdir(folder);
  });

  afterEach(() => {
    process.chdir(before);
    rmSync(folder, { recursive: true });
  });

  const file = (path: string, ageHours: number) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'x');
    const at = new Date(now - ageHours * HOUR_MS);
    utimesSync(path, at, at);
    return path;
  };

  it('deletes only the files of statuses that are over', async () => {
    const running = file('private-uploads/status/running.jpg', 23.5);
    const over = file('private-uploads/status/over.jpg', 25.5);
    // From before the files moved: everyone could read this folder.
    const oldFolder = file('uploads/status/over.mp4', 48);
    const chatFile = file('uploads/holiday.jpg', 1000);

    await expect(removeExpiredStatusFiles(now)).resolves.toBe(2);

    expect(existsSync(running)).toBe(true);
    expect(existsSync(over)).toBe(false);
    expect(existsSync(oldFolder)).toBe(false);
    expect(existsSync(chatFile)).toBe(true);
  });

  it('does nothing when no status was ever posted', async () => {
    await expect(removeExpiredStatusFiles(now)).resolves.toBe(0);
  });
});
