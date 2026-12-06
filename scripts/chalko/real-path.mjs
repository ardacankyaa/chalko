import path from 'node:path';
import { realpath } from 'node:fs/promises';

/**
 * The real path of the nearest existing ancestor, joined with the parts that do not exist yet. Comparing this with a
 * realpath'd root catches aliases of the same folder: a Windows 8.3 short name (C:\Users\RUNNER~1) or a linked folder.
 */
export async function realPathOfNearest(target) {
  const absolute = path.resolve(target),
    missing = [];
  for (let current = absolute; ;) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}
