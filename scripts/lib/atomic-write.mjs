import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { replaceFile } from '../../src/platform/atomic-replace.mjs';
/** Write text to a sibling temporary file (path + '.' + 8 random hex + '.tmp') and rename it over path. writeOptions go to
 * writeFile unchanged. With removeTempOnError, a failed write or rename removes the temporary file before the error is rethrown;
 * without it the temporary file is left as it was. */
export async function atomicWrite(path, text, writeOptions, { removeTempOnError = false } = {}) {
  const temp = path + '.' + randomUUID().slice(0, 8) + '.tmp';
  if (!removeTempOnError) {
    await writeFile(temp, text, writeOptions);
    await replaceFile(temp, path);
    return;
  }
  try {
    await writeFile(temp, text, writeOptions);
    await replaceFile(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
