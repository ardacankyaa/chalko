import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-recovery-replacement-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit', { checksOnly: true });
  return { root, state };
}
test('new supervisor cannot overwrite legacy unresolved launch evidence before a child sees it', async t => {
  const { root, state } = await fixture(t);
  await mkdir(join(root, '.chalko/supervisor'), { recursive: true });
  const path = join(root, '.chalko/supervisor/state.json');
  await writeFile(
    path,
    JSON.stringify({
      schema: 1,
      root,
      taskId: state.id,
      nonce: 'old-unresolved',
      pid: 99999999,
      phase: 'running',
      childPid: null,
      childLaunchPending: false,
    }),
  );
  const before = await readFile(path, 'utf8');
  let calls = 0;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        calls++;
        throw Error('unsafe dispatch');
      },
    }),
    /supervisor|durable child-start/i,
  );
  assert.equal(calls, 0);
  assert.equal(await readFile(path, 'utf8'), before);
});
test('programmatic createTask cannot erase an unconfirmed task receipt to bypass recovery', async t => {
  const { root, state } = await fixture(t);
  state.status = 'paused';
  state.interruption = {
    termination: 'unconfirmed',
    stopRequestedAt: new Date().toISOString(),
    processes: [],
    terminationUnconfirmed: [],
  };
  await saveTask(state);
  const path = join(root, '.chalko/task.json'),
    before = await readFile(path, 'utf8');
  await assert.rejects(createTask(root, 'fix', { checksOnly: true }), /termination|unconfirmed|recovery/i);
  assert.equal(await readFile(path, 'utf8'), before);
});
