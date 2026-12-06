import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
test('literal local URL resources used by validators are protected alongside imported modules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-validator-resource-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node scripts/validate.mjs' } }),
  );
  await writeFile(
    join(root, 'scripts/validate.mjs'),
    "import {readFile}from'node:fs/promises';await readFile(new URL('./launcher.cs',import.meta.url));",
  );
  await writeFile(join(root, 'scripts/launcher.cs'), 'class Validator {}');
  await writeFile(join(root, 'app.js'), 'export const value=1;');
  const files = await protectedValidationFiles(await inspectRepository(root));
  assert.ok(files.includes('scripts/launcher.cs'));
  assert.ok(!files.includes('app.js'));
});
