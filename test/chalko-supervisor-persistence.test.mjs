import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask } from '../scripts/chalko/harness.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
test('failure to persist the first supervisor journal always releases ownership', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-persist-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  await createTask(root, 'audit', { checksOnly: true });
  const dir = join(root, '.chalko', 'supervisor');
  await mkdir(join(dir, 'state.json'), { recursive: true });
  await assert.rejects(() => runSupervisor(root));
  const release = await ownCheckpoint(join(dir, 'owner.json'));
  await release();
});
