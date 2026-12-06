import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isDirectModule(url, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(url));
  } catch {
    return false;
  }
}
