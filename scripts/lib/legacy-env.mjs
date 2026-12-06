// The product was called VYRUN before it was renamed to CHALKO. Environment variables set under the former prefix
// (VYRUN_PLAYWRIGHT_PATH, VYRUN_COMMAND, VYRUN_OWNER_DATA_DIR, ...) still apply: each one fills its CHALKO_ name when
// that name is unset. A CHALKO_ value always wins. Entry points import this module first, before any module that reads
// the environment while loading.
export const LEGACY_ENV_PREFIX = 'VYRUN_';

export function applyLegacyEnv(env = process.env) {
  const applied = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith(LEGACY_ENV_PREFIX) || key.length === LEGACY_ENV_PREFIX.length) continue;
    const target = 'CHALKO_' + key.slice(LEGACY_ENV_PREFIX.length);
    if (env[target] !== undefined) continue;
    env[target] = env[key];
    applied.push(target);
  }
  return applied;
}

applyLegacyEnv();
