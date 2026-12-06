import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { runCommand, stopAllProcesses, registerProcess, terminateProcessTree } from '../scripts/chalko/process.mjs';

const delay = ms => new Promise(done => setTimeout(done, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};
async function poll(path, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      return await readFile(path, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await delay(20);
  }
  throw Error('Fixture readiness deadline exceeded: ' + path);
}
async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-termination-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..' + sep) && rel.startsWith('chalko-termination-'));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return root;
}

test(
  'stopAllProcesses reports each owned tree as confirmed gone only after it actually exited',
  { timeout: 20000 },
  async t => {
    const root = await folder(t);
    const warm = await runCommand({ command: ['node', '-e', 'process.exit(0)'], cwd: root, timeoutMs: 15000 });
    assert.equal(warm.status, 'passed', warm.reason);
    const descendant =
      "require('node:fs').writeFileSync('grandchild.pid',String(process.pid));setInterval(()=>{},1000);";
    const parent =
      "require('node:child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(descendant) +
      "],{stdio:'ignore',windowsHide:true});require('node:fs').writeFileSync('parent.pid',String(process.pid));setInterval(()=>{},1000);";
    const running = runCommand({ command: ['node', '-e', parent], cwd: root, timeoutMs: 15000 });
    const parentPid = Number(await poll(join(root, 'parent.pid'))),
      grandchildPid = Number(await poll(join(root, 'grandchild.pid')));
    assert.ok(alive(parentPid) && alive(grandchildPid), 'Both fixture processes must be alive before the stop');
    const started = Date.now();
    const results = await stopAllProcesses();
    assert.ok(Date.now() - started < 4000, 'Termination confirmation must stay bounded');
    assert.ok(
      Array.isArray(results) && results.length >= 1,
      'stopAllProcesses must return one entry per owned process',
    );
    for (const entry of results) {
      assert.ok(Number.isSafeInteger(entry.pid) && entry.pid > 0);
      assert.equal(typeof entry.scope, 'string');
      if (process.platform === 'win32') assert.equal(entry.confirmed, true, JSON.stringify(entry));
      else {
        assert.equal(entry.confirmed, false);
        assert.equal(entry.scope, 'guardian');
        assert.equal(entry.reason, 'guardian_cleanup_unverified');
      }
    }
    // Windows: a job member is gone once the launcher's job closed. POSIX: a SIGKILLed
    // descendant may remain a zombie until init reaps it, outside CHALKO's control.
    const reaped = Date.now() + (process.platform === 'win32' ? 0 : 1000);
    while (alive(parentPid) || alive(grandchildPid)) {
      if (Date.now() >= reaped) break;
      await delay(20);
    }
    assert.equal(alive(parentPid), false, 'A confirmed command process is still alive');
    assert.equal(alive(grandchildPid), false, 'A confirmed command tree left a descendant alive');
    const result = await running;
    assert.equal(result.status, 'failed');
    assert.equal(
      result.termination?.confirmed,
      process.platform === 'win32',
      'A stopped command result must carry an honest termination outcome',
    );
    if (process.platform !== 'win32') assert.equal(result.termination.reason, 'guardian_cleanup_unverified');
  },
);

test(
  'a process that does not exit is reported unconfirmed after a bounded wait, never assumed gone',
  { timeout: 15000 },
  async t => {
    const real = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000);"], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => {
      try {
        real.kill('SIGKILL');
      } catch {}
      real.stdout.destroy();
    });
    await new Promise((ok, fail) => {
      real.once('error', fail);
      real.stdout.once('data', ok);
    });
    // A handle whose kill request is ignored and which never reports exit.
    const stubborn = new EventEmitter();
    stubborn.pid = real.pid;
    stubborn.exitCode = null;
    stubborn.signalCode = null;
    stubborn.kill = () => true;
    const unregister = registerProcess(stubborn, { contained: true });
    t.after(unregister);
    const started = Date.now();
    const first = terminateProcessTree(stubborn),
      second = terminateProcessTree(stubborn);
    assert.equal(first, second, 'Termination stays memoized per process');
    const outcome = await first;
    assert.ok(Date.now() - started < 4000, 'An unconfirmed termination must still return within its bound');
    assert.equal(outcome.pid, real.pid);
    assert.equal(outcome.confirmed, false);
    assert.equal(typeof outcome.reason, 'string');
    assert.equal(alive(real.pid), true, 'Fixture must still be alive, so confirmed:false is the truth');
  },
);

test('an already exited process and an empty registry report without guessing', async () => {
  const done = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true, stdio: 'ignore' });
  await new Promise(ok => done.once('close', ok));
  let signalled = 0;
  const contained = new EventEmitter();
  contained.pid = done.pid;
  contained.exitCode = 0;
  contained.signalCode = null;
  contained.kill = () => {
    signalled++;
    return true;
  };
  const unregister = registerProcess(contained, { contained: true });
  try {
    const outcome = await terminateProcessTree(contained);
    assert.equal(outcome.pid, done.pid);
    assert.equal(signalled, 0, 'An exited child must not be signalled: its PID may already be reused');
    // Windows: the exited launcher closed its kill-on-close job. POSIX: the exited,
    // non-detached child never led a process group, so its descendants are unverifiable.
    if (process.platform === 'win32') assert.deepEqual(outcome, { pid: done.pid, confirmed: true, scope: 'job' });
    else
      assert.deepEqual(outcome, {
        pid: done.pid,
        confirmed: false,
        scope: 'process',
        reason: 'descendants_unverified',
      });
  } finally {
    unregister();
  }
  assert.deepEqual(await terminateProcessTree(null), { pid: null, confirmed: true, scope: 'none' });
});

test(
  'an uncontained tree whose intermediate parent already exited is never reported confirmed',
  { timeout: 15000 },
  async t => {
    const root = await folder(t),
      pidfile = join(root, 'c.pid');
    // A -> B -> C(detached); B exits, so C is no longer reachable through A's tree.
    const C =
      "require('fs').writeFileSync(" + JSON.stringify(pidfile) + ',String(process.pid));setInterval(()=>{},1000)';
    const B =
      "require('child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(C) +
      "],{stdio:'ignore',detached:true,windowsHide:true}).unref();setTimeout(()=>process.exit(0),300)";
    const A =
      "require('child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(B) +
      "],{stdio:'ignore',windowsHide:true});setInterval(()=>{},1000)";
    const a = spawn(process.execPath, ['-e', A], { stdio: 'ignore', windowsHide: true });
    const unregister = registerProcess(a);
    let c;
    t.after(() => {
      unregister();
      try {
        a.kill('SIGKILL');
      } catch {}
      if (c)
        try {
          process.kill(c, 'SIGKILL');
        } catch {}
    });
    c = Number(await poll(pidfile));
    await delay(700);
    const outcome = await terminateProcessTree(a);
    assert.equal(
      outcome.confirmed,
      false,
      'Orphaned descendant left alive was reported confirmed: ' + JSON.stringify(outcome),
    );
    assert.equal(outcome.reason, 'descendants_unverified');
    assert.equal(alive(c), true, 'Fixture orphan must still be alive, so confirmed:false is the truth');
  },
);
