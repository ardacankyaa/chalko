import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { registerProcess, terminateProcessTree } from '../scripts/chalko/process.mjs';
async function ready() {
  const c = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000);"], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((ok, fail) => {
    c.once('error', fail);
    c.stdout.once('data', ok);
    c.once('exit', () => fail(Error('Fixture exited before ready')));
  });
  return c;
}
test(
  'contained Windows cleanup uses its retained child handle rather than a reused numeric PID',
  { skip: process.platform !== 'win32' },
  async () => {
    const target = await ready(),
      unrelated = await ready();
    let unregister;
    try {
      // Controlled simulation of PID reuse: numeric lookup points at the second
      // owned fixture, while the retained child handle still identifies the first.
      const stale = new EventEmitter();
      stale.pid = unrelated.pid;
      stale.kill = signal => target.kill(signal);
      target.once('close', (...args) => stale.emit('close', ...args));
      unregister = registerProcess(stale, { contained: true });
      const ended = new Promise(resolve => target.once('exit', resolve));
      await terminateProcessTree(stale);
      await new Promise(r => setTimeout(r, 80));
      assert.equal(unrelated.exitCode, null, 'Numeric-PID cleanup killed the unrelated fixture');
      assert.equal(unrelated.signalCode, null);
      process.kill(unrelated.pid, 0);
      await Promise.race([
        ended,
        new Promise((_, fail) => {
          const timer = setTimeout(() => fail(Error('Owned child handle was not terminated')), 4000);
          timer.unref();
        }),
      ]);
      assert.ok(target.exitCode !== null || target.signalCode !== null, 'Owned child did not report termination');
    } finally {
      unregister?.();
      target.kill();
      unrelated.kill();
      target.stdout.destroy();
      unrelated.stdout.destroy();
    }
  },
);
