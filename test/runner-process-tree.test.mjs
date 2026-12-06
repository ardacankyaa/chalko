import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun, nextJob, claimJob, applyResult, DEFAULT_MODELS } from '../src/engine.mjs';
import { callCommand, runSteps, adapterDeadlineExit } from '../scripts/runner.mjs';
import { stopAllProcesses } from '../scripts/chalko/process.mjs';
import { windowsJobLauncher } from '../scripts/chalko/windows-job.mjs';
// The adapter budget includes launch preparation; build the Windows launcher once up front.
test.before(async () => {
  if (process.platform === 'win32') await windowsJobLauncher();
});

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
async function gone(pid, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !alive(pid);
}
async function waitForFile(path, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const text = await readFile(path, 'utf8');
      if (text.trim()) return text.trim();
    } catch {}
    if (Date.now() > end) throw Error('adapter did not start its descendant');
    await new Promise(r => setTimeout(r, 50));
  }
}
// A harmless adapter: starts one long-lived descendant, records its PID, then
// either hangs (timeout) or floods stdout past the 1 MiB adapter limit.
// Windows: libuv already ends a Node parent's non-detached children with it, so
// the descendant is detached to stand in for a non-Node adapter's subprocess.
// POSIX: a descendant that starts its own session leaves the owned group on
// purpose (outside the documented guarantee), so it stays in the group.
function adapterWithDescendant(pidFile, mode) {
  const options = process.platform === 'win32' ? "{stdio:'ignore',detached:true}" : "{stdio:'ignore'}";
  const script =
    "const {spawn}=require('node:child_process');const fs=require('node:fs');" +
    "const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)']," +
    options +
    ');fs.writeFileSync(' +
    JSON.stringify(pidFile) +
    ',String(g.pid));' +
    (mode === 'flood'
      ? "const chunk='x'.repeat(65536);setTimeout(()=>{for(let i=0;i<40;i++)process.stdout.write(chunk);},300);"
      : '') +
    'setInterval(()=>{},1000);';
  return { command: [process.execPath, '-e', script] };
}
async function withDescendant(mode, timeoutMs) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-runner-tree-')),
    pidFile = join(dir, 'descendant.pid');
  let pid = null;
  try {
    // Observe the outcome at once: under load the deadline may pass while the PID file is awaited.
    const outcome = callCommand(adapterWithDescendant(pidFile, mode), { protocol: 'chalko/v1' }, { timeoutMs }).then(
      () => null,
      e => e,
    );
    const first = await Promise.race([
      waitForFile(pidFile, timeoutMs + 5000).then(Number),
      outcome.then(() => 'settled'),
    ]);
    pid = first === 'settled' ? Number(await waitForFile(pidFile, 1000).catch(() => 0)) : first;
    assert.ok(
      pid > 0,
      'the adapter must start its descendant before the deadline (machine too loaded for this budget)',
    );
    const error = await outcome;
    return { error, pid, goneAfterSettle: await gone(pid) };
  } finally {
    if (pid && alive(pid))
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    await rm(dir, { recursive: true, force: true });
  }
}

test('adapter timeout stops the descendant tree before the call settles and reports the termination outcome', async () => {
  const { error, goneAfterSettle } = await withDescendant('hang', 6000);
  assert.ok(error, 'timeout must reject');
  assert.match(error.message, /^Adapter timeout: operation outcome may be unknown/);
  assert.ok(error.termination, 'termination outcome is attached');
  assert.equal(typeof error.termination.confirmed, 'boolean');
  if (process.platform === 'win32') {
    assert.equal(error.termination.scope, 'job');
    assert.equal(error.termination.confirmed, true);
  }
  assert.equal(goneAfterSettle, true, 'descendant process must not outlive the adapter call');
});

test('adapter output overflow uses the same tree termination path', async () => {
  const { error, goneAfterSettle } = await withDescendant('flood', 20000);
  assert.ok(error, 'overflow must reject');
  assert.equal(error.message.startsWith('Adapter output exceeded 1 MiB'), true);
  assert.ok(error.termination, 'termination outcome is attached');
  if (process.platform === 'win32') assert.equal(error.termination.confirmed, true);
  assert.equal(goneAfterSettle, true, 'descendant process must not outlive the adapter call');
});

const node = script => ({ command: [process.execPath, '-e', script] });
test('successful JSON, quota, nonzero exit, invalid JSON and a large request keep their contracts', async () => {
  const echo = node(
    "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const r=JSON.parse(s);console.log(JSON.stringify({size:s.length,acceptedRoute:r.route}))})",
  );
  const big = { route: { model: 'm', effort: 'low' }, context: { blob: 'y'.repeat(300000) } };
  const ok = await callCommand(echo, big);
  assert.equal(ok.size, JSON.stringify(big).length);
  assert.deepEqual(ok.acceptedRoute, { model: 'm', effort: 'low' });
  const quota = await callCommand(
    node(
      "console.log(JSON.stringify({error:{code:'quota_exceeded',retryAt:'2099-01-01T00:00:00Z'}}));process.exitCode=3",
    ),
    {},
  );
  assert.equal(quota.error.code, 'quota_exceeded');
  await assert.rejects(
    callCommand(node("console.log('{}');process.exitCode=2"), {}),
    /^Error: Adapter exited unsuccessfully \(2\)/,
  );
  await assert.rejects(
    callCommand(node("console.log('not json')"), {}),
    /Adapter must return one JSON object on stdout/,
  );
  await assert.rejects(
    callCommand({ command: [join(tmpdir(), 'chalko-missing-adapter-' + process.pid)] }, {}),
    /^Error: Adapter could not start/,
  );
  assert.throws(() => callCommand({ command: [] }, {}), /argv array/);
});

const finding = {
  key: 'wrong-value',
  title: 'Wrong value',
  severity: 'high',
  expected: 'Correct value',
  actual: 'Wrong value',
  reproduction: ['Inspect value'],
  evidence: ['fixture:1'],
};
function stateAtRepair() {
  const NOW = Date.now();
  const s = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'Area' }], policy: { autoRepair: true } }, NOW);
  const finish = result => {
    const job = nextJob(s, NOW);
    assert.ok(job);
    claimJob(s, job.id, NOW);
    applyResult(s, job.id, result, NOW);
  };
  finish({ findings: [finding] });
  finish({ findings: [] });
  finish({ findings: [] });
  finish({ confirmed: true });
  const repair = nextJob(s, NOW);
  assert.equal(repair?.kind, 'repair');
  return s;
}
test('an interrupted repair with an unconfirmed tree is recorded, made uncertain and never re-dispatched automatically', async () => {
  const s = stateAtRepair();
  const calls = [];
  const execute = async (adapter, request) => {
    calls.push(request.job.kind);
    const error = Error('Adapter timeout: operation outcome may be unknown');
    error.termination = { pid: 4242, confirmed: false, scope: 'process-tree', reason: 'descendants_unverified' };
    throw error;
  };
  await runSteps({ state: s, config: { models: DEFAULT_MODELS, adapter: { command: ['adapter'] } }, execute });
  assert.deepEqual(calls, ['repair']);
  const repair = s.jobs.find(j => j.kind === 'repair');
  assert.equal(repair.status, 'uncertain');
  assert.ok(s.jobs.some(j => j.kind === 'reconcile' && j.originalJobId === repair.id && j.status === 'pending'));
  assert.equal(s.status, 'awaiting_decision');
  assert.match(s.reason, /process tree termination unconfirmed/);
  assert.deepEqual(s.processTermination, {
    jobId: repair.id,
    pid: 4242,
    confirmed: false,
    scope: 'process-tree',
    reason: 'descendants_unverified',
    at: s.processTermination.at,
  });
  await runSteps({ state: s, config: { models: DEFAULT_MODELS, adapter: { command: ['adapter'] } }, execute });
  assert.deepEqual(calls, ['repair'], 'no automatic re-dispatch after an uncertain write');
});

// Fake children through the internal spawn seam: deterministic race and cleanup cases.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
  }
  child.kill = signal => {
    child.kills.push(signal);
    return true;
  };
  return child;
}
const adapter = { command: [process.execPath, '-e', '0'] };
test('an asynchronous launch error settles once and removes every listener', async () => {
  const child = fakeChild();
  const call = callCommand(
    adapter,
    {},
    {
      timeoutMs: 5000,
      spawnProcess: () => {
        setImmediate(() => {
          child.emit('error', Object.assign(Error('spawn x ENOENT'), { code: 'ENOENT' }));
          child.emit('close', -4058);
        });
        return child;
      },
    },
  );
  await assert.rejects(call, /^Error: Adapter could not start: ENOENT$/);
  assert.equal(child.listenerCount('close'), 0);
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.listenerCount('error'), 1, 'only the inert error guard remains');
  assert.doesNotThrow(() => child.emit('error', Error('late')));
});
test('a child without stdio pipes is released and reported without registration', async () => {
  const child = fakeChild({ pid: 999999, pipes: false });
  await assert.rejects(
    callCommand(adapter, {}, { timeoutMs: 5000, spawnProcess: () => child }),
    /missing stdio \(stdin, stdout, stderr\)/,
  );
  assert.deepEqual(child.kills, ['SIGKILL']);
});
test('exit 124 is a timeout only once the deadline has passed', () => {
  const child = fakeChild({ pid: 999998 }),
    deadline = Date.now() + 10000;
  assert.equal(adapterDeadlineExit(child, 124, deadline, deadline - 5000), false);
  assert.equal(adapterDeadlineExit(child, 0, deadline, deadline), false);
  // Windows: every owned launch is contained, so 124 at the deadline is the launcher's timeout.
  if (process.platform === 'win32') assert.equal(adapterDeadlineExit(child, 124, deadline, deadline), true);
});
test('a quota response that exits 124 before the deadline is still a quota response', async () => {
  const value = await callCommand(
    node(
      "console.log(JSON.stringify({error:{code:'quota_exceeded',retryAt:'2099-01-01T00:00:00Z'}}));process.exitCode=124",
    ),
    {},
    { timeoutMs: 20000 },
  );
  assert.equal(value.error.code, 'quota_exceeded');
});
test('an adapter stopped from outside settles with that stop outcome', async () => {
  const call = callCommand(node('setInterval(()=>{},1000)'), {}, { timeoutMs: 30000 }).then(
    () => null,
    e => e,
  );
  await new Promise(r => setTimeout(r, 1500));
  const outcomes = await stopAllProcesses();
  const error = await call;
  assert.ok(outcomes.length >= 1);
  assert.match(error?.message ?? '', /^Adapter stopped: operation outcome may be unknown$/);
  assert.ok(error.termination && typeof error.termination.confirmed === 'boolean');
});
test('relative working folders, the node alias and numeric-text timeouts keep working', async () => {
  const value = await callCommand(
    {
      command: [
        'node',
        '-e',
        "process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd()})))",
      ],
    },
    {},
    { cwd: '.', timeoutMs: '20000' },
  );
  assert.equal(value.cwd, process.cwd());
  assert.throws(() => callCommand(adapter, {}, { timeoutMs: 'soon' }), /positive number of milliseconds/);
});
test('a launcher deadline exit inside the grace window takes the timeout path once', async () => {
  const child = fakeChild({ pid: 999997 });
  let closes = 0;
  const call = callCommand(
    adapter,
    {},
    {
      timeoutMs: 1000,
      spawnProcess: () => {
        setTimeout(() => {
          child.exitCode = 124;
          child.emit('exit', 124);
          child.emit('close', 124);
          closes++;
          child.emit('close', 124);
          closes++;
        }, 850);
        return child;
      },
    },
  ).then(
    () => null,
    e => e,
  );
  const error = await call;
  assert.equal(closes, 2);
  if (process.platform === 'win32') {
    assert.match(error?.message ?? '', /^Adapter timeout: operation outcome may be unknown$/);
    assert.deepEqual(child.kills, [], 'an exited launcher is never signalled');
    assert.deepEqual(
      { scope: error.termination.scope, confirmed: error.termination.confirmed },
      { scope: 'job', confirmed: true },
    );
  } else assert.ok(error, 'settles once with an error');
});
