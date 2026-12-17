// chalko.config.json can add commands that run as checks, so it is read the same careful way everywhere: the install pin, the
// gate and a direct chalko check. Each part of Chalko validates the keys it owns; this checks the file and that it holds an object.
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

export const CONFIG_FILE = 'chalko.config.json';
const MAX_CONFIG_BYTES = 1024 * 1024;

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/**
 * The bytes of chalko.config.json, or null when the project has none. A link is refused: its target could change, or lie outside
 * the project, without the file itself changing. The open file is compared with what lstat saw, so a file replaced by a link in
 * between is refused too.
 */
export async function readConfigBytes(root) {
  const path = join(root, CONFIG_FILE);
  let info;
  try {
    info = await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (info.isSymbolicLink()) throw Error(CONFIG_FILE + ' is a link; Chalko reads only a regular file');
  if (!info.isFile() || info.size > BigInt(MAX_CONFIG_BYTES))
    throw Error(CONFIG_FILE + ' is not a regular file of at most 1 MiB');
  const handle = await open(path, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, info)) throw Error(CONFIG_FILE + ' changed while Chalko was reading it');
    const bytes = await handle.readFile();
    if (bytes.length > MAX_CONFIG_BYTES) throw Error(CONFIG_FILE + ' is not a regular file of at most 1 MiB');
    return bytes;
  } finally {
    await handle.close();
  }
}

/** The parsed config, or {} when the project has none. Throws when the file is a link, unreadable or not a JSON object. */
export async function readConfig(root) {
  const bytes = await readConfigBytes(root);
  if (bytes === null) return {};
  let config;
  try {
    config = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw Error(CONFIG_FILE + ' is not valid JSON (' + error.message + ')', { cause: error });
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error(CONFIG_FILE + ' must hold a JSON object');
  return config;
}
