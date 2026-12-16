import { lstat, mkdir } from 'node:fs/promises';

/**
 * Creates a folder, refusing one that is a symbolic link or junction. Writing through a link the agent planted would put Chalko's
 * files wherever the link points.
 */
export async function ensureRealFolder(path, { mode = 0o700 } = {}) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw Error('Refusing a linked folder: ' + path);
    if (!info.isDirectory()) throw Error('Not a folder: ' + path);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(path, { recursive: true, mode });
}
