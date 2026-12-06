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
import * as gateTrialMod from '../qa/gate-trial.mjs';
import * as localConnMod from '../qa/local-connection.mjs';
import * as projIntMod from '../qa/project-integration.mjs';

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

// --- 3. qa/gate-trial.mjs ---

test('qa/gate-trial runTrialProcess: timeout kills detached descendant tree and closes stream files', async t => {
  assert.equal(typeof gateTrialMod.runTrialProcess, 'function', 'qa/gate-trial must export runTrialProcess');
  const dir = await tempDir(t, 'chalko-spawn-gate-trial-'),
    pidFile = join(dir, 'desc.pid');
  const streamPath = join(dir, 'agent-stream.jsonl'),
    errPath = join(dir, 'agent-stderr.txt');
  let descPid = null;
  try {
    const runPromise = gateTrialMod.runTrialProcess({
      command: [process.execPath, '-e', spawnDescendantScript(pidFile)],
      cwd: dir,
      env: process.env,
      timeoutMs: 1800,
      streamPath,
      errPath,
    });
    descPid = await waitForPid(pidFile, 8000);
    assert.equal(alive(descPid), true, 'descendant must start before timeout');
    const res = await runPromise;
    assert.equal(res.timedOut, true);
    assert.ok(res.termination, 'termination outcome must be attached');
    if (process.platform === 'win32') {
      assert.equal(res.termination.scope, 'job');
      assert.equal(res.termination.confirmed, true);
    }
    assert.equal(await gone(descPid), true, 'detached descendant must not outlive trial timeout');
    assert.deepEqual(await stopAllProcesses(), []);
  } finally {
    if (descPid && alive(descPid))
      try {
        process.kill(descPid, 'SIGKILL');
      } catch {}
  }
});

test('qa/gate-trial runTrialProcess: sync throw, missing stdio, async error and external stopAllProcesses', async t => {
  assert.equal(typeof gateTrialMod.runTrialProcess, 'function');
  const dir = await tempDir(t, 'chalko-spawn-gate-edges-');
  const paths = tag => ({ streamPath: join(dir, tag + '-out.jsonl'), errPath: join(dir, tag + '-err.txt') });
  // Sync spawn throw.
  await assert.rejects(
    gateTrialMod.runTrialProcess({
      command: [process.execPath, '-e', '0'],
      cwd: dir,
      env: process.env,
      timeoutMs: 5000,
      ...paths('sync'),
      spawnProcess: () => {
        throw Object.assign(Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
      },
    }),
    /^Error: Trial process could not launch: UNKNOWN: spawn UNKNOWN$/,
  );
  // Missing stdio (EMFILE).
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    const child = fakeChild({ pid: 2147483003, pipes: false });
    await assert.rejects(
      gateTrialMod.runTrialProcess({
        command: [process.execPath, '-e', '0'],
        cwd: dir,
        env: process.env,
        timeoutMs: 5000,
        ...paths('emfile'),
        spawnProcess: () => {
          process.nextTick(() => child.emit('error', Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })));
          return child;
        },
      }),
      /^Error: Trial process could not launch: missing stdio \(stdout, stderr\)$/,
    );
    await delay(40);
    assert.deepEqual(child.kills, ['SIGKILL']);
    // Async child error settles cleanly without uncaught exception.
    const errChild = fakeChild({ pid: undefined, pipes: true });
    const errRes = await gateTrialMod.runTrialProcess({
      command: [process.execPath, '-e', '0'],
      cwd: dir,
      env: process.env,
      timeoutMs: 5000,
      ...paths('asyncerr'),
      spawnProcess: () => {
        process.nextTick(() => errChild.emit('error', Object.assign(Error('spawn ENOENT'), { code: 'ENOENT' })));
        return errChild;
      },
    });
    assert.equal(errRes.exitCode, null);
    assert.match(errRes.error, /ENOENT/);
    assert.deepEqual(await stopAllProcesses(), []);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught, []);
  // External stopAllProcesses (Ctrl-C path) terminates descendant.
  const pidFile = join(dir, 'stop.pid');
  let descPid = null;
  try {
    const running = gateTrialMod.runTrialProcess({
      command: [process.execPath, '-e', spawnDescendantScript(pidFile)],
      cwd: dir,
      env: process.env,
      timeoutMs: 30000,
      ...paths('ctrlc'),
    });
    descPid = await waitForPid(pidFile, 8000);
    const outcomes = await stopAllProcesses();
    assert.ok(outcomes.length >= 1);
    const res = await running;
    assert.equal(await gone(descPid), true, 'descendant must stop on stopAllProcesses');
    assert.ok(res.termination, 'external termination outcome preserved');
  } finally {
    if (descPid && alive(descPid))
      try {
        process.kill(descPid, 'SIGKILL');
      } catch {}
  }
});

// --- 4. qa/local-connection.mjs ---

test('qa/local-connection startLocalMcpProxy: timeout and close-hang kill detached descendants, plus launch guards', async t => {
  assert.equal(
    typeof localConnMod.startLocalMcpProxy,
    'function',
    'qa/local-connection must export startLocalMcpProxy',
  );
  const dir = await tempDir(t, 'chalko-spawn-local-conn-');
  // Timeout kills detached descendant before rejecting.
  {
    const pidFile = join(dir, 'timeout.pid');
    let descPid = null;
    try {
      const proxy = await localConnMod.startLocalMcpProxy({
        command: [process.execPath, '-e', spawnDescendantScript(pidFile)],
        cwd: dir,
        timeoutMs: 600,
        lifetimeMs: 15000,
      });
      descPid = await waitForPid(pidFile, 8000);
      assert.equal(alive(descPid), true);
      await assert.rejects(proxy.rpc('initialize', {}), /Native proxy timeout/);
      assert.equal(await gone(descPid), true, 'detached descendant must not leak on RPC timeout');
      assert.deepEqual(await stopAllProcesses(), []);
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
  // close() on process ignoring stdin EOF falls back to terminateProcessTree instead of hanging.
  {
    const pidFile = join(dir, 'hangclose.pid');
    let descPid = null;
    try {
      const proxy = await localConnMod.startLocalMcpProxy({
        command: [process.execPath, '-e', spawnDescendantScript(pidFile, 'process.stdin.resume();')],
        cwd: dir,
        timeoutMs: 5000,
        lifetimeMs: 15000,
        closeTimeoutMs: 350,
      });
      descPid = await waitForPid(pidFile, 8000);
      await assert.rejects(proxy.close(), /did not exit/);
      assert.equal(await gone(descPid), true, 'descendant must be terminated when proxy ignores EOF');
      assert.deepEqual(await stopAllProcesses(), []);
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
  // Sync spawn throw & EMFILE missing stdio.
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    await assert.rejects(
      localConnMod.startLocalMcpProxy({
        command: [process.execPath, '-e', '0'],
        cwd: dir,
        spawnProcess: () => {
          throw Object.assign(Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
        },
      }),
      /^Error: Native proxy could not launch: UNKNOWN: spawn UNKNOWN$/,
    );
    const child = fakeChild({ pid: 2147483004, pipes: false });
    await assert.rejects(
      localConnMod.startLocalMcpProxy({
        command: [process.execPath, '-e', '0'],
        cwd: dir,
        spawnProcess: () => {
          process.nextTick(() => child.emit('error', Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })));
          return child;
        },
      }),
      /^Error: Native proxy could not launch: missing stdio \(stdin, stdout, stderr\)$/,
    );
    await delay(40);
    assert.deepEqual(child.kills, ['SIGKILL']);
    assert.deepEqual(await stopAllProcesses(), []);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught, []);
  // External stopAllProcesses (Ctrl-C path) stops proxy and detached descendant.
  {
    const pidFile = join(dir, 'ctrlc.pid');
    let descPid = null;
    try {
      const proxy = await localConnMod.startLocalMcpProxy({
        command: [process.execPath, '-e', spawnDescendantScript(pidFile)],
        cwd: dir,
        timeoutMs: 15000,
        lifetimeMs: 30000,
      });
      descPid = await waitForPid(pidFile, 8000);
      const pendingCall = proxy.rpc('initialize', {}).then(
        () => null,
        e => e,
      );
      const outcomes = await stopAllProcesses();
      assert.ok(outcomes.length >= 1);
      const err = await pendingCall;
      assert.ok(err, 'in-flight rpc must reject on stopAllProcesses');
      assert.equal(await gone(descPid), true, 'descendant must stop on stopAllProcesses');
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
});

// --- 5. qa/project-integration.mjs ---

test('qa/project-integration connectMcpSession: timeout, failed initialize, close-hang and launch guards contain descendants', async t => {
  assert.equal(typeof projIntMod.connectMcpSession, 'function', 'qa/project-integration must export connectMcpSession');
  const dir = await tempDir(t, 'chalko-spawn-project-int-');
  // Fake MCP server that answers initialize, spawns a detached descendant, and hangs on tools/call.
  const fakeServerScript = (pidFile, initializeDelayMs = 0) => {
    const opts = process.platform === 'win32' ? "{stdio:'ignore',detached:true}" : "{stdio:'ignore'}";
    return (
      "const {spawn}=require('node:child_process');const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});" +
      "const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)']," +
      opts +
      ');fs.writeFileSync(' +
      JSON.stringify(pidFile) +
      ',String(g.pid));' +
      "rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{serverInfo:{name:'chalko'}}})+'\\n')," +
      initializeDelayMs +
      ');});' +
      'setInterval(()=>{},1000);'
    );
  };
  // Request timeout kills detached descendant tree before rejecting.
  {
    const pidFile = join(dir, 'timeout.pid');
    let descPid = null;
    try {
      const session = await projIntMod.connectMcpSession({
        // A cold server may spend more than 600 ms initializing. This fixture deterministically crosses that boundary
        // before the tool call, whose own 600 ms timeout still has to stop the server and its descendant.
        command: [process.execPath, '-e', fakeServerScript(pidFile, 750)],
        cwd: dir,
        initializeTimeoutMs: 5000,
        requestTimeoutMs: 600,
        lifetimeMs: 15000,
      });
      descPid = await waitForPid(pidFile, 8000);
      assert.equal(alive(descPid), true);
      const err = await session.request('tools/call', { name: 'get_review_state', arguments: {} }).then(
        () => null,
        e => e,
      );
      assert.match(err?.message ?? '', /MCP response timeout/);
      assert.ok(err.termination, 'termination outcome must be attached');
      if (process.platform === 'win32') {
        assert.equal(err.termination.scope, 'job');
        assert.equal(err.termination.confirmed, true);
      }
      assert.equal(await gone(descPid), true, 'detached descendant must not outlive MCP timeout');
      assert.deepEqual(await stopAllProcesses(), []);
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
  // Failed initialize terminates server and its detached descendant.
  {
    const pidFile = join(dir, 'init-fail.pid');
    let descPid = null;
    try {
      const p = projIntMod.connectMcpSession({
        command: [process.execPath, '-e', spawnDescendantScript(pidFile)],
        cwd: dir,
        requestTimeoutMs: 700,
        lifetimeMs: 15000,
      });
      descPid = await waitForPid(pidFile, 8000);
      await assert.rejects(p, /MCP response timeout/);
      assert.equal(await gone(descPid), true, 'failed initialize must kill detached descendant');
      assert.deepEqual(await stopAllProcesses(), []);
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
  // close() on server ignoring stdin EOF terminates tree instead of hanging.
  {
    const pidFile = join(dir, 'hang-close.pid');
    let descPid = null;
    try {
      const session = await projIntMod.connectMcpSession({
        command: [process.execPath, '-e', fakeServerScript(pidFile)],
        cwd: dir,
        requestTimeoutMs: 5000,
        lifetimeMs: 15000,
        closeTimeoutMs: 350,
      });
      descPid = await waitForPid(pidFile, 8000);
      await assert.rejects(session.close(), /did not exit/);
      assert.equal(await gone(descPid), true, 'descendant must be terminated when MCP server ignores EOF');
      assert.deepEqual(await stopAllProcesses(), []);
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
  // Sync spawn throw & EMFILE missing stdio.
  const uncaught = [];
  const onUncaught = e => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    await assert.rejects(
      projIntMod.connectMcpSession({
        command: [process.execPath, '-e', '0'],
        cwd: dir,
        spawnProcess: () => {
          throw Object.assign(Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
        },
      }),
      /^Error: MCP server could not launch: UNKNOWN: spawn UNKNOWN$/,
    );
    const child = fakeChild({ pid: 2147483005, pipes: false });
    await assert.rejects(
      projIntMod.connectMcpSession({
        command: [process.execPath, '-e', '0'],
        cwd: dir,
        spawnProcess: () => {
          process.nextTick(() => child.emit('error', Object.assign(Error('spawn EMFILE'), { code: 'EMFILE' })));
          return child;
        },
      }),
      /^Error: MCP server could not launch: missing stdio \(stdin, stdout, stderr\)$/,
    );
    await delay(40);
    assert.deepEqual(child.kills, ['SIGKILL']);
    assert.deepEqual(await stopAllProcesses(), []);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught, []);
  // External stopAllProcesses (Ctrl-C path) stops MCP server and detached descendant.
  {
    const pidFile = join(dir, 'ctrlc.pid');
    let descPid = null;
    try {
      const session = await projIntMod.connectMcpSession({
        command: [process.execPath, '-e', fakeServerScript(pidFile)],
        cwd: dir,
        requestTimeoutMs: 15000,
        lifetimeMs: 30000,
      });
      descPid = await waitForPid(pidFile, 8000);
      const inflight = session.request('tools/call', { name: 'get_review_state', arguments: {} }).then(
        () => null,
        e => e,
      );
      const outcomes = await stopAllProcesses();
      assert.ok(outcomes.length >= 1);
      const err = await inflight;
      assert.ok(err, 'in-flight request must reject on stopAllProcesses');
      assert.equal(await gone(descPid), true, 'descendant must stop on stopAllProcesses');
    } finally {
      if (descPid && alive(descPid))
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {}
    }
  }
});
