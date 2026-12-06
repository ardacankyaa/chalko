import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, runTask, saveTask } from '../scripts/chalko/harness.mjs';
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-recovery-entry-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'check', command: ['node', '-e', "require('node:fs').writeFileSync('.chalko/dispatched','yes')"] },
      ],
    }),
  );
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  state.status = 'paused';
  await saveTask(state);
  await mkdir(join(root, '.chalko/supervisor'), { recursive: true });
  const journal = {
    schema: 1,
    root,
    taskId: state.id,
    nonce: 'fixture-stop-nonce',
    pid: process.pid,
    processLifetimeOwned: false,
    phase: 'stopped',
    childPid: null,
    childLaunchPending: false,
    childExit: { pid: process.pid, code: 0, signal: null, observedAt: new Date().toISOString() },
    childTermination: { pid: process.pid, confirmed: false, scope: 'process-tree', reason: 'descendants_unverified' },
  };
  await writeFile(join(root, '.chalko/supervisor/state.json'), JSON.stringify(journal));
  return { root, state };
}
test('programmatic runTask cannot bypass unconfirmed supervisor-owned process recovery', async t => {
  const { state } = await fixture(t);
  let dispatched = 0;
  await runTask(state, {
    executeCheck: async () => {
      dispatched++;
      throw Error('must not dispatch');
    },
    invokeAgent: async () => {
      dispatched++;
      throw Error('must not invoke');
    },
  });
  assert.equal(dispatched, 0);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /supervisor|termination|process/i);
});
for (const command of ['resume', 'audit', 'fix'])
  test(
    command + ' cannot bypass a saved supervisor stop when task.interruption is absent',
    { timeout: 20000 },
    async t => {
      const { root, state } = await fixture(t);
      const args = [
        cli,
        command,
        root,
        '--json',
        '--checks-only',
        '--trust-checks',
        ...(command === 'resume' ? [] : ['--new']),
      ];
      const result = await exec(process.execPath, args, { windowsHide: true, timeout: 15000 }).catch(error => error);
      const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      assert.equal(saved.id, state.id, 'Unresolved supervisor receipt was bypassed by replacing task');
      assert.match(JSON.parse(result.stdout).stopReason, /supervisor|termination|process/i);
      await assert.rejects(readFile(join(root, '.chalko/dispatched')), { code: 'ENOENT' });
    },
  );
