import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
import { parseRepairPlan, applyRepairPlan } from '../scripts/chalko/repair-plan.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [p, s] of Object.entries({
    'app.js': 'export const value=1;\n',
    'helper.js': 'export const helper=2;\n',
    'test.js': '// immutable check\n',
    'AGENTS.md': 'Follow acceptance criteria.\n',
    'TASK.md': 'Value must equal 3.\n',
    'package.json': JSON.stringify({ scripts: { test: 'node test.js' } }),
  }))
    await writeFile(join(root, p), s);
  const manifest = await inspectRepository(root);
  return {
    root,
    manifest,
    allowedPaths: ['app.js', 'helper.js'],
    protectedPaths: await protectedValidationFiles(manifest),
  };
}
const plan = (f, path = 'app.js', content = 'export const value=3;\n') =>
  JSON.stringify({
    edits: [{ path, expectedHash: f.manifest.fileHashes[path], content }],
    summary: 'Repair demonstrated value',
  });
test('a bounded exact-hash edit changes only an authorized source and returns a verifiable receipt', async t => {
  const f = await fixture(t);
  let prepared = 0;
  const parsed = parseRepairPlan(plan(f), f);
  const receipt = await applyRepairPlan(f, parsed, {
    beforeWrite: async () => {
      prepared++;
    },
  });
  assert.equal(await readFile(join(f.root, 'app.js'), 'utf8'), 'export const value=3;\n');
  assert.equal(await readFile(join(f.root, 'test.js'), 'utf8'), '// immutable check\n');
  assert.equal(prepared, 1);
  assert.equal(receipt.written[0].path, 'app.js');
  assert.equal(receipt.written[0].fromHash, f.manifest.fileHashes['app.js']);
  assert.match(receipt.written[0].toHash, /^[a-f0-9]{64}$/);
});
test('all edits are prevalidated before any write; stale second target does not partially apply the first', async t => {
  const f = await fixture(t),
    text = JSON.stringify({
      edits: [
        { path: 'app.js', expectedHash: f.manifest.fileHashes['app.js'], content: 'new app' },
        { path: 'helper.js', expectedHash: f.manifest.fileHashes['helper.js'], content: 'new helper' },
      ],
    });
  const parsed = parseRepairPlan(text, f);
  await writeFile(join(f.root, 'helper.js'), 'external edit');
  let prepared = 0;
  await assert.rejects(
    () =>
      applyRepairPlan(f, parsed, {
        beforeWrite: async () => {
          prepared++;
        },
      }),
    /changed/,
  );
  assert.equal(await readFile(join(f.root, 'app.js'), 'utf8'), 'export const value=1;\n');
  assert.equal(prepared, 0);
});
test('plans cannot edit validators, instructions, private paths, new files or scope aliases', async t => {
  const f = await fixture(t);
  for (const path of [
    'test.js',
    'package.json',
    'AGENTS.md',
    'TASK.md',
    '.env',
    '.chalko/task.json',
    '.vyrun/task.json',
    'new.js',
    '../outside.js',
    './app.js',
    'app.js:stream',
  ]) {
    assert.throws(() => parseRepairPlan(plan(f, path), f), /scope|protected|path/i);
  }
  assert.throws(
    () =>
      parseRepairPlan(
        JSON.stringify({ edits: [{ path: 'app.js', expectedHash: '0'.repeat(64), content: 'wrong' }] }),
        f,
      ),
    /hash/i,
  );
  const item = JSON.parse(plan(f)).edits[0];
  assert.throws(() => parseRepairPlan(JSON.stringify({ edits: [item, item] }), f), /duplicate/i);
  assert.throws(() => parseRepairPlan(plan(f, 'app.js', 'a'.repeat(70000)), f), /bound/i);
});
test('an alternate root cannot redirect an otherwise valid repair plan', async t => {
  const f = await fixture(t),
    other = await fixture(t),
    parsed = parseRepairPlan(plan(f), f);
  await assert.rejects(() => applyRepairPlan({ ...f, root: other.root }, parsed), /root|scope/);
  assert.equal(await readFile(join(other.root, 'app.js'), 'utf8'), 'export const value=1;\n');
});
test('symlink replacements are rejected before source mutation', async t => {
  const f = await fixture(t),
    parsed = parseRepairPlan(plan(f), f);
  await rm(join(f.root, 'app.js'));
  try {
    await symlink(join(f.root, 'helper.js'), join(f.root, 'app.js'));
  } catch (e) {
    if (['EPERM', 'EACCES'].includes(e.code)) return;
    throw e;
  }
  await assert.rejects(() => applyRepairPlan(f, parsed), /link|scope/);
  assert.equal(await readFile(join(f.root, 'helper.js'), 'utf8'), 'export const helper=2;\n');
});
test('pause before application causes no writes; partial application reports only completed receipts', async t => {
  const f = await fixture(t),
    item = JSON.parse(plan(f)).edits[0],
    second = { path: 'helper.js', expectedHash: f.manifest.fileHashes['helper.js'], content: 'changed helper' };
  const parsed = parseRepairPlan(JSON.stringify({ edits: [item, second] }), f);
  await assert.rejects(() => applyRepairPlan(f, parsed, { shouldStop: () => true }), /stopped/);
  assert.equal(await readFile(join(f.root, 'app.js'), 'utf8'), 'export const value=1;\n');
  let stopped = false;
  await assert.rejects(
    () =>
      applyRepairPlan(f, parsed, {
        shouldStop: () => stopped,
        onWrite: async () => {
          stopped = true;
        },
      }),
    e => {
      assert.equal(e.written.length, 1);
      return /stopped/.test(e.message);
    },
  );
  assert.equal(await readFile(join(f.root, 'helper.js'), 'utf8'), 'export const helper=2;\n');
});
test('native fallback is explicit structured intent with no simultaneous edit payload', async t => {
  const f = await fixture(t);
  assert.equal(parseRepairPlan('{"needsNative":true,"reason":"Requires a new module"}', f).needsNative, true);
  assert.throws(
    () => parseRepairPlan(JSON.stringify({ ...JSON.parse(plan(f)), needsNative: true, reason: 'also edit' }), f),
    /ambiguous/i,
  );
});
