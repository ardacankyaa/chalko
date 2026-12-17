// Pins chalko.config.json the way install-hooks does, without writing hook files, so a test can exercise the gate's pin check.
import { configFingerprint, INSTALL_RECORD } from '../../src/state/config-pin.mjs';
import { openProjectState } from '../../src/state/store.mjs';

export async function pinConfig(root, { env = process.env } = {}) {
  const config = await configFingerprint(root);
  const state = await openProjectState(root, { env });
  await state.write(INSTALL_RECORD, { schema: 1, config, pinnedAt: new Date().toISOString() });
  return config;
}
