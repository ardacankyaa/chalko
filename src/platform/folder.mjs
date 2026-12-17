import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

/** The project's .chalko folder, which holds only reports and other output; Git ignores it. */
export async function outputFolder(root) {
  const folder = join(root, '.chalko');
  await ensureRealFolder(folder, { mode: 0o755 });
  // Create only: never write through a .gitignore that already exists, which could be a planted link.
  await writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  return folder;
}
