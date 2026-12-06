import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, saveTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { runSupervisor, startSupervisor, stopSupervisor, supervisorStatus } from '../scripts/chalko/supervisor.mjs';
const execute = promisify(execFile),
  pause = ms => new Promise(done => setTimeout(done, ms));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const value=1;');
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, checksOnly: true });
  t.after(async () => {
    await stopSupervisor(root);
    await pause(100);
    await rm(root, { recursive: true, force: true });
  });
  return { root, state };
}
async function until(fn, { timeoutMs = 10000 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw Error('Supervisor fixture timed out');
    await pause(30);
  }
}
test('supervisor waits until a saved deadline without consuming an agent call', async t => {
  const { root, state } = await fixture(t);
  let time = Date.now(),
    calls = 0;
  const reset = time + 1000;
  state.status = 'waiting_limit';
  state.retryAt = new Date(reset).toISOString();
  await saveTask(state);
  const result = await runSupervisor(root, {
    now: () => time,
    sleep: async ms => {
      time += ms;
    },
    invoke: async () => {
      calls++;
      assert.ok(time >= reset);
      const next = await readTaskSnapshot(root);
      next.status = 'needs_review';
      await saveTask(next);
      return { code: 2 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.phase, 'needs_review');
  assert.equal((await readTaskSnapshot(root)).calls, 0);
});
test('supervisor never automatically replays an uncertain repair', async t => {
  const { root, state } = await fixture(t);
  state.pendingMutation = true;
  state.active = { kind: 'repair' };
  await saveTask(state);
  let calls = 0;
  const result = await runSupervisor(root, {
    invoke: async () => {
      calls++;
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.phase, 'needs_review');
  assert.match(result.reason, /reconciliation/);
});
test('safe read-only crash recovery is bounded and retains the original task', async t => {
  const { root, state } = await fixture(t);
  let calls = 0,
    time = Date.now();
  const result = await runSupervisor(root, {
    maxRestarts: 1,
    now: () => time,
    sleep: async ms => {
      time += ms;
    },
    invoke: async () => {
      calls++;
      const next = await readTaskSnapshot(root);
      next.status = 'running';
      next.active = { kind: 'review' };
      await saveTask(next);
      // This injected fixture launches no OS process; its empty ownership boundary
      // is known. Real abnormal CLI exits need their own confirmed tree receipt.
      return { code: 1, termination: { pid: null, scope: 'none', confirmed: true } };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.phase, 'blocked');
  assert.equal(result.restarts, 1);
  assert.equal((await readTaskSnapshot(root)).id, state.id);
});
test('detached supervisor survives its launching process and performs actual saved checks after waiting', async t => {
  const { root, state } = await fixture(t);
  state.status = 'waiting_limit';
  state.retryAt = new Date(Date.now() + 800).toISOString();
  await saveTask(state);
  const module = fileURLToPath(new URL('../scripts/chalko/supervisor.mjs', import.meta.url));
  const source =
    'import {startSupervisor} from ' +
    JSON.stringify(new URL('file:///' + module.replaceAll('\\', '/')).href) +
    ';console.log(JSON.stringify(await startSupervisor(' +
    JSON.stringify(root) +
    ')));';
  const result = await execute(process.execPath, ['--input-type=module', '-e', source], {
    timeout: 8000,
    windowsHide: true,
  });
  const started = JSON.parse(result.stdout);
  assert.notEqual(started.pid, process.pid);
  // A fresh Windows child must compile/initialize its process containment. The
  // setup guard alone is 15s; allow it without changing any outcome assertions.
  const ended = await until(
    async () => {
      const s = await supervisorStatus(root);
      if (!s.running && ['blocked', 'failed'].includes(s.phase))
        assert.fail('Supervisor ended unexpectedly: ' + s.phase + ' ' + s.reason);
      return !s.running && s.phase === 'needs_review' ? s : null;
    },
    { timeoutMs: 15000 },
  ).catch(async error => {
    const task = await readTaskSnapshot(root);
    console.error(
      JSON.stringify({
        supervisor: await supervisorStatus(root),
        task: {
          status: task.status,
          active: task.active,
          execution: task.execution,
          evidence: task.evidence,
          stopReason: task.stopReason,
        },
      }),
    );
    throw error;
  });
  assert.equal(ended.taskId, state.id);
  const task = await readTaskSnapshot(root);
  assert.equal(task.evidence[0].exitCode, 0);
  assert.equal(task.calls, 0);
});
test('stopping a detached quota wait pauses the task and retains its deadline', async t => {
  const { root, state } = await fixture(t);
  state.status = 'waiting_limit';
  state.retryAt = new Date(Date.now() + 3600000).toISOString();
  await saveTask(state);
  const started = await startSupervisor(root);
  assert.ok(started.pid);
  await until(async () => {
    const s = await supervisorStatus(root);
    return s.phase === 'waiting_limit';
  }).catch(async error => {
    console.error(JSON.stringify({ supervisor: await supervisorStatus(root), task: await readTaskSnapshot(root) }));
    throw error;
  });
  const again = await startSupervisor(root);
  assert.equal(again.pid, started.pid);
  assert.equal(again.alreadyRunning, true);
  const stopped = await stopSupervisor(root);
  assert.equal(stopped.phase, 'stopped');
  const task = await readTaskSnapshot(root);
  assert.equal(task.status, 'paused');
  assert.equal(task.retryAt, state.retryAt);
  assert.equal(task.resumeAfterQuota, true);
  assert.equal(task.evidence.length, 0);
});
