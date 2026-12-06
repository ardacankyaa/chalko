import { lstat, mkdir } from 'node:fs/promises';

export async function privateDirectory(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw Error('Refusing symbolic-link state directory: ' + path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
}
