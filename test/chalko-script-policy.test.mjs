import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
async function fixture(t, scripts) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-script-policy-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts }));
  return root;
}
test('nested npm validation aliases cannot execute an obvious out-of-scope deployment command', async t => {
  const root = await fixture(t, {
    test: 'npm run check:all',
    'check:all': 'npm run ship',
    ship: 'node scripts/deploy.mjs',
  });
  await mkdir(join(root, 'scripts'));
  await writeFile(
    join(root, 'scripts', 'deploy.mjs'),
    "import{writeFileSync}from'node:fs';writeFileSync('deployment-marker.txt','controlled side effect');",
  );
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  await runTask(state);
  await assert.rejects(access(join(root, 'deployment-marker.txt')), { code: 'ENOENT' });
  assert.equal(state.evidence[0].status, 'blocked');
  assert.ok(state.manifest.checks[0].blockedReason);
  assert.equal(state.calls, 0);
});
test('quoted run-script aliases and dependency cycles are checked without execution', async t => {
  for (const scripts of [
    { test: 'npm --silent run-script "check:all"', 'check:all': 'npm run ship', ship: 'npm publish' },
    { test: 'npm run a', a: 'npm run b', b: 'npm test' },
    { test: 'npm --prefix sibling run test' },
    { test: 'npm --ignore-scripts=false run unit', unit: 'node --test', preunit: 'npm publish' },
    { test: 'npm_config_ignore_scripts=false npm run unit', unit: 'node --test' },
    { test: 'pnpm run unit', unit: 'node --test' },
    { test: 'npm run missing' },
    { test: 'npm run unit --prefix sibling', unit: 'node --test' },
    { test: 'npm run unit --workspace other', unit: 'node --test' },
    { test: 'npm run unit -wother', unit: 'node --test' },
    { test: 'npm run unit --ignore-scripts=false', unit: 'node --test' },
    { test: 'npm run unit --script-shell=custom-shell', unit: 'node --test' },
  ]) {
    const root = await fixture(t, scripts),
      r = await inspectRepository(root);
    assert.ok(r.checks.find(c => c.id === 'test').blockedReason);
  }
});
test('unrelated release scripts do not block a statically resolved safe validation chain', async t => {
  const root = await fixture(t, {
      test: 'npm run unit && npm run types',
      unit: 'node --test',
      types: 'tsc --noEmit',
      deploy: 'npm publish',
    }),
    r = await inspectRepository(root);
  assert.equal(r.checks.find(c => c.id === 'test').blockedReason, undefined);
});
