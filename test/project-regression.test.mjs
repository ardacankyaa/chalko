import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { regressionCoverage } from '../src/project/regression.mjs';

async function gitProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-regression-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length;\n}\n');
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\ntest('total', () => total([]));\n",
  );
  return { root, base: commit() };
}

const coverage = async (root, input) => {
  const manifest = await discover(root);
  return regressionCoverage(root, { manifest, hashes: installHashes(manifest), ...input });
};

test('a comment or layout edit since the Git base needs no test', async t => {
  const { root, base } = await gitProject(t);
  await writeFile(
    join(root, 'cart.mjs'),
    '/** Counts the items. */\nexport function total(items) {\n\n    return items.length; // one each\n}\n',
  );
  const quiet = await coverage(root, { base });
  assert.equal(quiet.status, 'not_needed');
  assert.deepEqual(quiet.layoutOnly, ['cart.mjs']);
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 1;\n}\n');
  const real = await coverage(root, { base });
  assert.deepEqual(real.behavior, ['cart.mjs']);
  assert.deepEqual(real.uncovered, ['cart.mjs']);
});

test('a comment edit after the prompt snapshot needs no test', async t => {
  const { root, base } = await gitProject(t);
  // Dirty before the prompt: a real change that belongs to an earlier turn.
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length * 2;\n}\n');
  const before = await discover(root);
  const snapshot = { files: installHashes(before), behavior: before.behaviorHashes };
  await writeFile(
    join(root, 'cart.mjs'),
    '// Doubled on purpose.\nexport function total(items) {\n  return items.length * 2;\n}\n',
  );
  const result = await coverage(root, { base, snapshot });
  assert.equal(result.status, 'not_needed');
  assert.deepEqual(result.layoutOnly, ['cart.mjs']);
  // A snapshot without behavior hashes cannot tell, so the edit counts.
  assert.deepEqual((await coverage(root, { base, snapshot: { files: snapshot.files } })).behavior, ['cart.mjs']);
});

test('a test edited only in its comments is no evidence for a behavior change', async t => {
  const { root, base } = await gitProject(t);
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 1;\n}\n');
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\n// covers total\ntest('total', () => total([]));\n",
  );
  const result = await coverage(root, { base });
  assert.deepEqual(result.tests, []);
  assert.deepEqual(result.uncovered, ['cart.mjs']);
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\ntest('total', () => total([1]));\n",
  );
  assert.equal((await coverage(root, { base })).status, 'covered');
});
