import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
const stamp = () => new Date().toISOString();
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-supervisor-gate-guard-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(join(root, 'index.js'), 'export const value=1;');
  const state = await createTask(root, 'audit', { checksOnly: true }, { origin: 'gate' });
  state.origin = 'gate';
  await saveTask(state);
  await mkdir(join(root, '.chalko/supervisor'), { recursive: true });
  return { root, state };
}
const journal = (root, state, more = {}) => ({
  schema: 1,
  root,
  nonce: 'guard-episode',
  taskId: state.id,
  pid: 99999999,
  phase: 'stopped',
  processLifetimeOwned: true,
  childPid: null,
  childLaunchPending: false,
  childExit: { pid: 99999998, code: null, signal: 'SIGKILL', observedAt: stamp() },
  childTermination: { pid: 99999998, scope: 'process-tree', confirmed: false, reason: 'descendants_unverified' },
  ...more,
});
const run = (root, deps = {}) =>
  runGate({
    harness: 'claude',
    root,
    input: { cwd: root, session_id: 'new-session', hook_event_name: 'Stop' },
    options: { checksOnly: true, requireTests: false },
    deps: { env: {}, ...deps },
  });

for (const change of ['unconfirmed', 'launch-pending', 'exit-pending', 'malformed', 'wrong-root', 'bad-reconciliation'])
  test('gate blocks saved supervisor ' + change + ' before any new work', { timeout: 15000 }, async t => {
    const { root, state } = await fixture(t);
    let saved = journal(root, state);
    if (change === 'launch-pending') {
      delete saved.childTermination;
      delete saved.childExit;
      saved.childLaunchPending = true;
    }
    if (change === 'exit-pending') {
      delete saved.childTermination;
      delete saved.childExit;
      saved.childPid = 99999998;
    }
    if (change === 'wrong-root') saved.root = join(root, 'old-folder');
    if (change === 'bad-reconciliation')
      saved.terminationReconciliation = {
        kind: 'operator-inspection',
        nonce: 'another-episode',
        taskId: state.id,
        inspectedAt: stamp(),
      };
    await writeFile(
      join(root, '.chalko/supervisor/state.json'),
      change === 'malformed' ? '{invalid' : JSON.stringify(saved),
    );
    let calls = 0,
      creates = 0;
    const result = await run(root, {
      supervisorStatus: async () => ({ running: false }),
      runTask: async s => {
        calls++;
        s.status = 'needs_review';
        return s;
      },
      createTask: async () => {
        creates++;
        throw Error('No replacement allowed');
      },
    });
    assert.equal(result.kind, 'human');
    assert.match(result.output.systemMessage, /supervisor/i);
    assert.equal(calls, 0);
    assert.equal(creates, 0);
    const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(after.id, state.id);
    assert.equal(after.interruption, undefined, 'No synthetic interruption should be fabricated');
  });

test(
  'a matching explicit supervisor inspection receipt permits ordinary gate checks without upgrading termination',
  { timeout: 15000 },
  async t => {
    const { root, state } = await fixture(t),
      saved = journal(root, state);
    saved.terminationReconciliation = {
      kind: 'operator-inspection',
      nonce: saved.nonce,
      taskId: state.id,
      inspectedAt: stamp(),
    };
    await writeFile(join(root, '.chalko/supervisor/state.json'), JSON.stringify(saved));
    let calls = 0;
    await run(root, {
      supervisorStatus: async () => ({ running: false }),
      runTask: async s => {
        calls++;
        s.status = 'needs_review';
        return s;
      },
    });
    assert.equal(calls, 1);
    const after = JSON.parse(await readFile(join(root, '.chalko/supervisor/state.json'), 'utf8'));
    assert.deepEqual(after, saved);
    assert.equal(after.childTermination.confirmed, false);
  },
);
