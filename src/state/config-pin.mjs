// chalko.config.json can add commands that run as trusted checks. install-hooks records its hash outside the project, and the gate
// refuses to run anything when the file no longer matches, so an agent cannot add or change a trusted check by editing it.
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openProjectState } from './store.mjs';

export const INSTALL_RECORD = 'install';
export const CONFIG_FILE = 'chalko.config.json';
const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * A hash of chalko.config.json, or 'absent' when the project has none. A link is refused: its target could change, or lie outside
 * the project, without the file itself changing.
 */
export async function configFingerprint(root) {
  const path = join(root, CONFIG_FILE);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
  if (info.isSymbolicLink()) throw Error(CONFIG_FILE + ' is a link; Chalko reads only a regular file');
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES)
    throw Error(CONFIG_FILE + ' is not a regular file of at most 1 MiB');
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

/** Records the current config hash for the project. Called by install-hooks, never by the gate itself. */
export async function pinConfig(root, { env = process.env } = {}) {
  const config = await configFingerprint(root);
  const state = await openProjectState(root, { env });
  await state.write(INSTALL_RECORD, { schema: 1, config, pinnedAt: new Date().toISOString() });
  return config;
}

/** The pinned config hash, or null when install-hooks has not run for this project. */
export async function readConfigPin(state) {
  const record = await state.read(INSTALL_RECORD);
  return typeof record?.config === 'string' ? record.config : null;
}
