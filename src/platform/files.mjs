// Reading a project file that the project's own content cannot redirect: a link anywhere on the path, a parent folder included,
// could point the read at a file outside the project, such as the person's keys, and its bytes would then be scanned or sent.
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Reads a regular file at a project-relative path with forward slashes, refusing a link at any depth.
 * @param {string} root
 * @param {string} path
 * @param {{ maxBytes?: number }} [limits]
 * @returns {Promise<{ bytes?: Buffer, skip?: string | null }>} bytes, or why not: skip is null when there is no regular file to
 *   read, and names the limit when the file is too large
 */
export async function readProjectFile(root, path, { maxBytes = Infinity } = {}) {
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return { skip: null };
  let info = null;
  for (let depth = 1; depth <= parts.length; depth++) {
    info = await lstat(join(root, ...parts.slice(0, depth))).catch(() => null);
    if (!info || info.isSymbolicLink()) return { skip: null };
  }
  if (!info.isFile()) return { skip: null };
  if (info.size > maxBytes) return { skip: 'over ' + Math.floor(maxBytes / 1024) + ' KiB' };
  const bytes = await readFile(join(root, path)).catch(() => null);
  return bytes ? { bytes } : { skip: null };
}
