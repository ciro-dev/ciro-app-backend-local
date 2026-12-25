import { copyFile, mkdir, unlink } from 'fs/promises';
import { extname, join } from 'path';

/**
 * Copies of reported pictures and files. The original can disappear at any
 * moment: a status ends after 24 hours, and a message can be deleted for
 * everyone. Only staff can open them, and the decision deletes them.
 */
export const REPORT_FILES_DIR = './private-uploads/reports';

/** Copies [path] for one report and returns the name of the copy. */
export async function keepReportFile(
  reportId: string,
  path: string,
): Promise<string> {
  await mkdir(REPORT_FILES_DIR, { recursive: true });
  const name = `${reportId}${extname(path)}`;
  await copyFile(path, join(REPORT_FILES_DIR, name));
  return name;
}

export async function removeReportFile(name: string): Promise<void> {
  await unlink(join(REPORT_FILES_DIR, name)).catch(() => undefined);
}
