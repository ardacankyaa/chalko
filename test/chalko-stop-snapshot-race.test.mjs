import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerProcess, withProcessSignal, stopAllProcesses } from '../scripts/chalko/process.mjs';
const exited = child => {
  child.exitCode = 0;
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
};
function retained() {
  const child = new EventEmitter();
  child.pid = 99999999;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    exited(child);
    return true;
  };
  return child;
}
test('scoped stop retains children that close while the request record is being persisted', async () => {
  const controller = new AbortController(),
    child = retained();
  let result, unregister;
  await withProcessSignal(
    controller.signal,
    async () => {
      unregister = registerProcess(child);
      controller.abort();
      await Promise.resolve();
    },
    {
      onStopRequested: async () => {
        exited(child);
      },
      onStop: value => {
        result = value;
      },
    },
  );
  unregister?.();
  assert.equal(result.processes.length, 1);
  assert.equal(result.processes[0].confirmed, false);
  assert.equal(result.processes[0].reason, 'descendants_unverified');
});
test('process-wide stop snapshots owned handles before awaiting request persistence', async () => {
  const child = retained(),
    unregister = registerProcess(child);
  let called = false;
  try {
    const result = await stopAllProcesses({
      onStopRequested: async () => {
        called = true;
        exited(child);
      },
    });
    assert.equal(called, true);
    assert.equal(result.length, 1);
    assert.equal(result[0].confirmed, false);
  } finally {
    unregister();
  }
});
