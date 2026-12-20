import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { CRITERIA_NAMES } from '../src/project/criteria.mjs';
import { discover } from '../src/project/discovery.mjs';
import { protectedValidationFiles } from '../src/project/protection.mjs';
import { validatorInventory, validatorPaths } from '../src/project/validators.mjs';
import { inspectRepository } from '../src/project/repository.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-criteria-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  return root;
}

test('host validation protection also discovers explicitly configured criteria from a bare adapter inventory', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs/product-contract.md'), 'Do not weaken this contract.');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles: ['docs/product-contract.md'] }));
  const protectedPaths = await protectedValidationFiles(await inspectRepository(root));
  assert.ok(protectedPaths.includes('docs/product-contract.md'));
});

test('every criteria name is discovered, protected and a validator, at the root or nested, and the docs list the same names', async t => {
  const root = await fixture(t);
  const paths = CRITERIA_NAMES.flatMap(name => [name, 'packages/web/' + name]);
  await mkdir(join(root, 'packages/web'), { recursive: true });
  for (const path of paths) await writeFile(join(root, path), 'What the work must do.\n');
  const manifest = await discover(root);
  for (const path of paths) assert.ok(manifest.criteriaFiles.includes(path), 'criteria: ' + path);
  // Root files first, so a reviewer's budget reads them before the nested ones.
  assert.deepEqual(manifest.criteriaFiles.slice(0, CRITERIA_NAMES.length), [...CRITERIA_NAMES].sort());
  const protectedPaths = await protectedValidationFiles(manifest);
  for (const path of paths) assert.ok(protectedPaths.includes(path), 'protected: ' + path);
  // A deleted criteria file is no longer in the inventory, so the name alone has to make it a validator.
  assert.deepEqual(validatorPaths(paths, { checks: [] }), paths);

  const docs = await readFile(new URL('../docs/COMPLETION-GATE.md', import.meta.url), 'utf8');
  const listed = /^- criteria files: (.+?);$/ms.exec(docs)?.[1].replace(/\s+/g, ' ') ?? '';
  assert.deepEqual(
    [...listed.matchAll(/`([A-Z-]+\.md)`/g)].map(m => m[1]),
    [...CRITERIA_NAMES],
  );
});

test('any number of criteria files found by name is fine; only the configured list has a limit', async t => {
  for (const count of [27, 28, 50]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-criteria-many-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (let i = 0; i < count; i++) {
      await mkdir(join(root, 'skills', 'skill-' + i), { recursive: true });
      await writeFile(join(root, 'skills', 'skill-' + i, 'SKILL.md'), 'Do task ' + i + '.\n');
    }
    await mkdir(join(root, 'docs'));
    await writeFile(join(root, 'docs/contract.md'), 'Totals include tax.\n');
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles: ['docs/contract.md'] }));
    const manifest = await discover(root);
    assert.equal(manifest.criteriaFiles.length, count + 1, String(count));
    const inventory = await validatorInventory(manifest);
    assert.ok(inventory.paths.includes('docs/contract.md'), String(count));
    assert.equal(inventory.paths.filter(path => path.endsWith('SKILL.md')).length, count, String(count));
  }
});
