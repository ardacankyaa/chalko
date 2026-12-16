import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { replaceFile } from './atomic-replace.mjs';

/** Writes text to a sibling temporary file and renames it over path, so readers see the old or the new content, never a mix. */
export async function atomicWrite(path, text, { mode = 0o600 } = {}) {
  const temp = path + '.' + randomUUID().slice(0, 8) + '.tmp';
  try {
    await writeFile(temp, text, { mode });
    await replaceFile(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
