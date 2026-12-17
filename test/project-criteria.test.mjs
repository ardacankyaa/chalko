import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { protectedValidationFiles } from '../src/project/protection.mjs';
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
