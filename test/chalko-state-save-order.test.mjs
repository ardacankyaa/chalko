import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, mkdir, rmdir, lstat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { saveState } from '../scripts/runner.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-state-order-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
test('concurrent intent saves preserve invocation order without sharing a temporary file', async t => {
  const root = await fixture(t),
    path = join(root, 'state.control.json'),
    writes = [];
  for (let i = 0; i < 32; i++)
    writes.push(saveState(path, { sequence: i, armed: i !== 31, payload: 'x'.repeat(8192) }));
  const results = await Promise.allSettled(writes);
  assert.equal(
    results.filter(r => r.status === 'rejected').length,
    0,
    'Concurrent writes collided instead of preserving intent',
  );
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.sequence, 31);
  assert.equal(saved.armed, false);
  assert.deepEqual(await readdir(root), ['state.control.json']);
});
test('state snapshots are captured when requested and one invalid snapshot cannot poison later saves', async t => {
  const root = await fixture(t),
    path = join(root, 'state.json'),
    value = { sequence: 1 };
  const first = saveState(path, value);
  value.sequence = 99;
  await first;
  assert.equal(JSON.parse(await readFile(path, 'utf8')).sequence, 1);
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => saveState(path, circular));
  await saveState(path, { sequence: 2 });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).sequence, 2);
});
test('a failed atomic replacement keeps the existing target and releases the per-path queue', async t => {
  const root = await fixture(t),
    path = join(root, 'state.json');
  await mkdir(path);
  await assert.rejects(() => saveState(path, { sequence: 1 }));
  assert.equal((await lstat(path)).isDirectory(), true, 'Never delete an existing target to force replacement');
  assert.deepEqual(await readdir(root), ['state.json'], 'Owned temporary files must be cleaned after failure');
  await rmdir(path);
  await saveState(path, { sequence: 2 });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).sequence, 2);
});
