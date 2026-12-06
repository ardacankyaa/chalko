import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyLegacyEnv } from '../scripts/lib/legacy-env.mjs';

test('VYRUN_ variables fill their CHALKO_ names without overriding a CHALKO_ value', () => {
  const env = {
    VYRUN_PLAYWRIGHT_PATH: '/opt/playwright',
    VYRUN_COMMAND: 'vyrun',
    CHALKO_COMMAND: 'chalko',
    VYRUN_: 'ignored',
    OTHER: 'kept',
  };
  assert.deepEqual(applyLegacyEnv(env), ['CHALKO_PLAYWRIGHT_PATH']);
  assert.equal(env.CHALKO_PLAYWRIGHT_PATH, '/opt/playwright');
  assert.equal(env.CHALKO_COMMAND, 'chalko');
  assert.equal(env.CHALKO_, undefined);
  assert.equal(env.VYRUN_PLAYWRIGHT_PATH, '/opt/playwright');
});

test('the CLI entry point applies VYRUN_ variables before its modules load', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const probe =
    "await import('./scripts/chalko.mjs').catch(() => {});" +
    'console.log(JSON.stringify(process.env.CHALKO_LEGACY_ENV_PROBE ?? null));';
  const env = { ...process.env, VYRUN_LEGACY_ENV_PROBE: 'from-vyrun' };
  delete env.CHALKO_LEGACY_ENV_PROBE;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: root, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim().split('\n').at(-1), '"from-vyrun"');
});
