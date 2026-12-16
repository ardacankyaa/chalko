// chalko.config.json can add commands that run as trusted checks. install-hooks records its hash outside the project, and the gate
// refuses to run anything when the file no longer matches, so an agent cannot add or change a trusted check by editing it.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { POLICY_FILES } from '../../scripts/chalko/policy-file.mjs';
import { openProjectState } from './store.mjs';

export const INSTALL_RECORD = 'install';

/** A hash of the config file the project would load, or 'absent' when it has none. */
export async function configFingerprint(root) {
  for (const file of POLICY_FILES) {
    let text;
    try {
      text = await readFile(join(root, file));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    return createHash('sha256').update(file).update('\0').update(text).digest('hex');
  }
  return 'absent';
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
