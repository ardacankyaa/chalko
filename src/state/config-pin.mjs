// chalko.config.json can add commands that run as trusted checks. install-hooks records its hash outside the project, and the gate
// refuses to run anything when the file no longer matches, so an agent cannot add or change a trusted check by editing it.
import { createHash } from 'node:crypto';
import { CONFIG_FILE, readConfigBytes } from '../project/config.mjs';
import { openProjectState } from './store.mjs';

export const INSTALL_RECORD = 'install';
export { CONFIG_FILE };

/** A hash of chalko.config.json, or 'absent' when the project has none. Refuses a link, like every read of the file. */
export async function configFingerprint(root) {
  const bytes = await readConfigBytes(root);
  return bytes === null ? 'absent' : createHash('sha256').update(bytes).digest('hex');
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
