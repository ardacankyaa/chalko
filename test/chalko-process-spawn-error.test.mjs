import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runCommand, stopAllProcesses } from '../scripts/chalko/process.mjs';
// A NUL byte in an environment value passes runCommand's own validation and host
// program resolution, then makes child_process.spawn throw synchronously
// (ERR_INVALID_ARG_VALUE) on every platform, including the Windows job-launcher path.
// It stands in for transient synchronous launch errors such as `spawn UNKNOWN`.
test('a synchronous spawn error resolves to a blocked result instead of rejecting', async () => {
  const r = await runCommand({
    command: ['node', '-e', 'process.exit(0)'],
    cwd: process.cwd(),
    env: { ...process.env, CHALKO_NUL_PROBE: 'a\0b' },
    timeoutMs: 10000,
  });
  assert.equal(r.status, 'blocked');
  assert.equal(r.exitCode, null);
  assert.equal(r.output, '');
  assert.match(r.reason, /^Process launch failed: ERR_INVALID_ARG_VALUE: /);
  assert.deepEqual(r.command, ['node', '-e', 'process.exit(0)']);
  assert.ok(Date.parse(r.startedAt) <= Date.parse(r.finishedAt));
  // Nothing was left registered or armed: a normal launch still works afterwards.
  const ok = await runCommand({ command: ['node', '-e', 'process.exit(0)'], cwd: process.cwd(), timeoutMs: 15000 });
  assert.equal(ok.status, 'passed', ok.reason);
});
// EMFILE/ENFILE: spawn does not throw but returns a child without pipes and emits
// 'error' on the next tick. No natural trigger is deterministic, so the internal
// spawnProcess seam returns such a child.
test('a child returned without its requested pipes is released, never registered and never timed out', async () => {
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    let killed = null;
    const spawnProcess = () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 2147483000,
        stdin: null,
        stdout: null,
        stderr: null,
        kill: s => {
          killed = s;
          return true;
        },
      });
      process.nextTick(() => child.emit('error', Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })));
      return child;
    };
    const r = await runCommand({
      command: ['node', '-e', 'process.exit(0)'],
      cwd: process.cwd(),
      timeoutMs: 50,
      spawnProcess,
    }).catch(e => ({ rejected: e.message }));
    assert.equal(r.status, 'blocked', JSON.stringify(r));
    assert.equal(r.exitCode, null);
    assert.equal(r.output, '');
    assert.equal(r.reason, 'Process launch failed: missing stdio (stdout, stderr)');
    assert.equal(killed, 'SIGKILL', 'a child with a PID is released');
    assert.deepEqual(await stopAllProcesses(), [], 'nothing stays registered');
  } finally {
    // Past the timeout and the 1100 ms force timer: no timer may fire on the null streams.
    await delay(1500);
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(
    uncaught.map(e => e.message),
    [],
  );
});
