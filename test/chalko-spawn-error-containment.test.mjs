import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { stopAllProcesses } from '../scripts/chalko/process.mjs';
import { windowsJobLauncher } from '../scripts/chalko/windows-job.mjs';
import { startConfiguredServer } from '../scripts/chalko/ui-check.mjs';
import * as guardianMod from '../scripts/chalko/posix-guardian.mjs';

test.before(async () => {
  if (process.platform === 'win32') await windowsJobLauncher();
});

const alive = pid => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
async function gone(pid, ms = 2500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await delay(50);
  }
  return !alive(pid);
}
async function waitForPid(path, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const n = Number((await readFile(path, 'utf8')).trim());
      if (Number.isInteger(n) && n > 0) return n;
    } catch {}
    if (Date.now() > end) throw Error('descendant pid file not written: ' + path);
    await delay(40);
  }
}
const freePort = () =>
  new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
function fakeChild({ pid = undefined, pipes = true } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  if (pipes) {
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
  } else {
    child.stdin = null;
    child.stdout = null;
    child.stderr = null;
  }
  child.kill = signal => {
    child.kills.push(signal);
    return true;
  };
  return child;
}
function spawnDescendantScript(pidFile, extra = '') {
  const opts = process.platform === 'win32' ? "{stdio:'ignore',detached:true}" : "{stdio:'ignore'}";
  return (
    "const {spawn}=require('node:child_process');const fs=require('node:fs');" +
    "const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)']," +
    opts +
    ');' +
    'fs.writeFileSync(' +
    JSON.stringify(pidFile) +
    ',String(g.pid));' +
    extra +
    'setInterval(()=>{},1000);'
  );
}
async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

// --- 1. scripts/chalko/ui-check.mjs ---

test('ui-check startConfiguredServer: synchronous spawn throw fails closed without registration', async () => {
  const port = await freePort();
  const target = {
    origin: 'http://127.0.0.1:' + port,
    readyPath: '/',
    start: ['node', '-e', '0'],
    startTimeoutMs: 2000,
  };
  // Injected synchronous throws (standing in for transient spawn UNKNOWN / ERR_INVALID_ARG_VALUE).
  await assert.rejects(
    startConfiguredServer(process.cwd(), target, {
      spawnProcess: () => {
        throw Object.assign(Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
      },
    }),
    /^Error: ui\.start could not launch: UNKNOWN: spawn UNKNOWN$/,
  );
  await assert.rejects(
    startConfiguredServer(process.cwd(), target, {
      spawnProcess: () => {
        throw Object.assign(TypeError('invalid env value'), { code: 'ERR_INVALID_ARG_VALUE' });
      },
    }),
    /^Error: ui\.start could not launch: ERR_INVALID_ARG_VALUE: invalid env value$/,
  );
  assert.deepEqual(await stopAllProcesses(), []);
});

test('ui-check startConfiguredServer: missing stdio (EMFILE) kills pid, guards error and never registers', async () => {
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    const port = await freePort(),
      child = fakeChild({ pid: 2147483001, pipes: false });
    const target = {
      origin: 'http://127.0.0.1:' + port,
      readyPath: '/',
      start: ['node', '-e', '0'],
      startTimeoutMs: 2000,
    };
    const spawnProcess = () => {
      process.nextTick(() => child.emit('error', Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })));
      return child;
    };
    await assert.rejects(
      startConfiguredServer(process.cwd(), target, { spawnProcess }),
      /^Error: ui\.start could not launch: missing stdio \(stdout, stderr\)$/,
    );
    await delay(50);
    assert.deepEqual(child.kills, ['SIGKILL']);
    assert.deepEqual(await stopAllProcesses(), []);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught, []);
});

test('ui-check startConfiguredServer: close() unregisters even without close event and late error never throws', async t => {
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  let ready = false;
  const stub = http.createServer((req, res) => {
    if (!ready) {
      res.destroy();
      return;
    }
    res.writeHead(200).end('ok');
  });
  await new Promise(ok => stub.listen(0, '127.0.0.1', ok));
  t.after(
    () =>
      new Promise(ok => {
        stub.closeAllConnections();
        stub.close(ok);
      }),
  );
  const port = stub.address().port;
  try {
    const child = fakeChild({ pid: 2147483002, pipes: true });
    const target = {
      origin: 'http://127.0.0.1:' + port,
      readyPath: '/',
      start: ['node', '-e', '0'],
      startTimeoutMs: 3000,
    };
    const srv = await startConfiguredServer(process.cwd(), target, {
      spawnProcess: () => {
        ready = true;
        return child;
      },
    });
    assert.doesNotThrow(() => {
      child.emit('error', Error('late error 1'));
      child.emit('error', Error('late error 2'));
    });
    await srv.close();
    assert.deepEqual(await stopAllProcesses(), [], 'close() must unregister even if child never emitted close');
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught, []);
});

// --- 2. scripts/chalko/posix-guardian.mjs ---

test('posix-guardian: synchronous spawn throw writes stderr, exits 125 and leaks no timers or signal handlers', async () => {
  assert.equal(typeof guardianMod.runGuardian, 'function', 'posix-guardian must export runGuardian');
  const signals = new EventEmitter(),
    chunks = [];
  let exitCode = null;
  const handle = guardianMod.runGuardian(['1234', String(Date.now() + 10000), 'fake-cmd'], {
    platform: 'linux',
    getPpid: () => 1234,
    spawnProcess: () => {
      throw Object.assign(Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
    },
    stderr: {
      write: s => {
        chunks.push(s);
      },
    },
    signals,
    setExitCode: c => {
      exitCode = c;
    },
  });
  assert.equal(handle, null);
  assert.equal(exitCode, 125);
  assert.match(chunks.join(''), /Contained program failed to start: UNKNOWN/);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
  assert.equal(signals.listenerCount('SIGINT'), 0);

  // Real CLI invocation under mocked linux platform with NUL byte in arg -> exit 125, NOT uncaught exit 1.
  const guardianPath = fileURLToPath(new URL('../scripts/chalko/posix-guardian.mjs', import.meta.url));
  const driver =
    `Object.defineProperty(process,'platform',{value:'linux'});` +
    `process.argv=[process.execPath,${JSON.stringify(guardianPath)},String(process.ppid),String(Date.now()+10000),'node','-e','a'+String.fromCharCode(0)+'b'];` +
    `await import(${JSON.stringify(new URL('../scripts/chalko/posix-guardian.mjs', import.meta.url).href)});`;
  const res = await new Promise(resolve =>
    execFile(
      process.execPath,
      ['--input-type=module', '-e', driver],
      { windowsHide: true, timeout: 5000 },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
    ),
  );
  assert.equal(res.code, 125, 'CLI sync spawn throw must exit 125, got stderr: ' + res.stderr);
  assert.match(res.stderr, /Contained program failed to start: ERR_INVALID_ARG_VALUE/);
});

test('posix-guardian: async error, invalid pid guard, SIGTERM escalation, SIGINT and normal exit cleanup', async () => {
  assert.equal(typeof guardianMod.supervise, 'function', 'posix-guardian must export supervise');
  // Async error with positive pid -> kills -pid, writes stderr, exits 125, cleans signal listeners.
  {
    const signals = new EventEmitter(),
      kills = [],
      chunks = [],
      child = fakeChild({ pid: 4242 });
    let exitCode = null;
    guardianMod.supervise({
      owner: 100,
      deadline: Date.now() + 10000,
      command: 'cmd',
      args: [],
      getPpid: () => 100,
      spawnProcess: () => child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
      stderr: { write: s => chunks.push(s) },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    child.emit('error', Object.assign(Error('spawn ENOENT'), { code: 'ENOENT' }));
    assert.doesNotThrow(() => child.emit('error', Error('duplicate error')));
    assert.deepEqual(kills, [[-4242, 'SIGKILL']]);
    assert.equal(exitCode, 125);
    assert.match(chunks.join(''), /Contained program failed to start: ENOENT/);
    assert.equal(signals.listenerCount('SIGTERM'), 0);
    assert.equal(signals.listenerCount('SIGINT'), 0);
  }
  // Non-positive / invalid pids must NEVER call kill(-0) or kill(NaN).
  for (const badPid of [0, -5, undefined, NaN]) {
    const signals = new EventEmitter(),
      kills = [],
      child = fakeChild({ pid: badPid });
    let exitCode = null;
    guardianMod.supervise({
      owner: 100,
      deadline: Date.now() + 10000,
      command: 'cmd',
      args: [],
      getPpid: () => 100,
      spawnProcess: () => child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
      stderr: { write: () => {} },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    signals.emit('SIGINT');
    child.emit('exit', 0, null);
    assert.deepEqual(kills, [], 'invalid pid ' + String(badPid) + ' must not be signalled');
    assert.equal(exitCode, 130);
  }
  // SIGTERM graceful -> SIGKILL escalation after 200ms -> exit 143.
  {
    const signals = new EventEmitter(),
      kills = [],
      child = fakeChild({ pid: 5151 });
    let exitCode = null;
    guardianMod.supervise({
      owner: 100,
      deadline: Date.now() + 10000,
      command: 'cmd',
      args: [],
      getPpid: () => 100,
      spawnProcess: () => child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
      stderr: { write: () => {} },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    signals.emit('SIGTERM');
    assert.deepEqual(kills, [[-5151, 'SIGTERM']]);
    await delay(260);
    assert.deepEqual(kills, [
      [-5151, 'SIGTERM'],
      [-5151, 'SIGKILL'],
    ]);
    child.emit('exit', null, 'SIGKILL');
    assert.equal(exitCode, 143);
    assert.equal(signals.listenerCount('SIGTERM'), 0);
    assert.equal(signals.listenerCount('SIGINT'), 0);
  }
  // Watch interval enforces owner reparent (125) and deadline expiry (124).
  {
    const signals = new EventEmitter(),
      kills = [],
      child = fakeChild({ pid: 6161 });
    let exitCode = null,
      ppid = 100;
    guardianMod.supervise({
      owner: 100,
      deadline: Date.now() + 10000,
      command: 'cmd',
      args: [],
      getPpid: () => ppid,
      spawnProcess: () => child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
      stderr: { write: () => {} },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    ppid = 1;
    await delay(160);
    assert.deepEqual(kills, [[-6161, 'SIGKILL']]);
    child.emit('exit', null, 'SIGKILL');
    assert.equal(exitCode, 125);
  }
  {
    const signals = new EventEmitter(),
      kills = [],
      child = fakeChild({ pid: 7171 });
    let exitCode = null,
      clock = 1000;
    guardianMod.supervise({
      owner: 100,
      deadline: 1050,
      command: 'cmd',
      args: [],
      getPpid: () => 100,
      now: () => clock,
      spawnProcess: () => child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
      stderr: { write: () => {} },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    clock = 1100;
    await delay(160);
    assert.deepEqual(kills, [[-7171, 'SIGKILL']]);
    child.emit('exit', null, 'SIGKILL');
    assert.equal(exitCode, 124);
  }
  // Invalid child handle returned by spawnProcess fails closed with 125.
  {
    const signals = new EventEmitter(),
      chunks = [];
    let exitCode = null;
    const h = guardianMod.supervise({
      owner: 100,
      deadline: Date.now() + 10000,
      command: 'cmd',
      args: [],
      getPpid: () => 100,
      spawnProcess: () => null,
      kill: () => {},
      stderr: { write: s => chunks.push(s) },
      signals,
      setExitCode: c => {
        exitCode = c;
      },
    });
    assert.equal(h, null);
    assert.equal(exitCode, 125);
    assert.match(chunks.join(''), /invalid child handle/);
  }
});
