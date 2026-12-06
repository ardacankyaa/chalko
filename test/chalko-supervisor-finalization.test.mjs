import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, readTaskSnapshot, saveTask } from '../scripts/chalko/harness.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
test('failed final journal persistence cannot strand an owned supervisor lock', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-finalize-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  await createTask(root, 'audit', { checksOnly: true });
  const dir = join(root, '.chalko', 'supervisor');
  let calls = 0;
  await assert.rejects(() =>
    runSupervisor(root, {
      invoke: async () => {
        calls++;
        const state = await readTaskSnapshot(root);
        state.status = 'needs_review';
        await saveTask(state);
        await mkdir(join(dir, 'state.json.tmp'));
        return { code: 2 };
      },
    }),
  );
  assert.equal(calls, 1);
  const release = await ownCheckpoint(join(dir, 'owner.json'));
  await release();
  assert.equal((await readTaskSnapshot(root)).status, 'needs_review');
});

test('supervisor records a diagnostic error type and callsite without copying exception text', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-diagnostic-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  await createTask(root, 'audit', { checksOnly: true });
  await assert.rejects(
    () =>
      runSupervisor(root, {
        invoke: async () => {
          throw new TypeError('sensitive-example-do-not-store');
        },
      }),
    /sensitive-example/,
  );
  const raw = await readFile(join(root, '.chalko', 'supervisor', 'state.json'), 'utf8'),
    journal = JSON.parse(raw);
  assert.equal(journal.failure.name, 'TypeError');
  assert.ok(journal.failure.frames.length > 0);
  assert.ok(!raw.includes('sensitive-example-do-not-store'));
  const release = await ownCheckpoint(join(root, '.chalko', 'supervisor', 'owner.json'));
  await release();
});
