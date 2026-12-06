import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { createRun, nextJob, claimJob, applyResult, recoverRun, DEFAULT_MODELS } from '../src/engine.mjs';
import { callCommand, runSteps, loadState, saveState, isContainmentLauncherFailure } from '../scripts/runner.mjs';
import { stopAllProcesses } from '../scripts/chalko/process.mjs';
import { windowsJobLauncher } from '../scripts/chalko/windows-job.mjs';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

const runnerUrl = new URL('../scripts/runner.mjs', import.meta.url).href;

const processUrl = new URL('../scripts/chalko/process.mjs', import.meta.url).href;

const engineUrl = new URL('../src/engine.mjs', import.meta.url).href;

const posixGuardianPath = fileURLToPath(new URL('../scripts/chalko/posix-guardian.mjs', import.meta.url));

test.before(async () => {
  if (process.platform === 'win32') await windowsJobLauncher();
});

const node = script => ({ command: [process.execPath, '-e', script] });

function fakeChild({ pid = 999901, pipes = true, onKill } = {}) {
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
    if (onKill) return onKill(child, signal);
    return true;
  };
  return child;
}

const finding = {
  key: 'wrong-value',
  title: 'Wrong value',
  severity: 'high',
  expected: 'Correct value',
  actual: 'Wrong value',
  reproduction: ['Inspect value'],
  evidence: ['fixture:1'],
};

function stateAtRepair(now = Date.now()) {
  const s = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'Area' }], policy: { autoRepair: true } }, now);
  const finish = result => {
    const job = nextJob(s, now);
    assert.ok(job);
    claimJob(s, job.id, now);
    applyResult(s, job.id, result, now);
  };
  finish({ findings: [finding] });
  finish({ findings: [] });
  finish({ findings: [] });
  finish({ confirmed: true });
  const repair = nextJob(s, now);
  assert.equal(repair?.kind, 'repair');
  return s;
}

// ---------------------------------------------------------------------------
// Graceful interruption and stop keep their termination record
// ---------------------------------------------------------------------------
test('POSIX graceful interruption inside 250 ms grace window preserves error.termination and runSteps processTermination', async () => {
  const script = `
    Object.defineProperty(process, 'platform', {value: 'linux'});
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {callCommand, runSteps} = await import(${JSON.stringify(runnerUrl)});
    const {withProcessSignal} = await import(${JSON.stringify(processUrl)});
    const {createRun, nextJob, claimJob, applyResult, DEFAULT_MODELS} = await import(${JSON.stringify(engineUrl)});

    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = [];
    child.kill = sig => { child.kills.push(sig); return true; };

    const realKill = process.kill.bind(process);
    const sigterms = [];
    process.kill = (pid, sig) => {
      if (pid === -child.pid && sig === 'SIGTERM') {
        sigterms.push(pid);
        // Adapter/guardian exits gracefully inside the 250 ms window (25 ms).
        setTimeout(() => {
          child.exitCode = 143;
          child.emit('exit', 143, null);
          child.emit('close', 143, null);
        }, 25);
        return true;
      }
      if (pid === -child.pid && sig === 0) {
        if (child.exitCode === null) return true;
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
      return realKill(pid, sig);
    };

    const now = 1700000000000;
    const s = createRun({mode: 'adapter', areas: [{id: 'a', label: 'Area'}], policy: {autoRepair: true}}, now);
    const finish = r => { const j = nextJob(s, now); claimJob(s, j.id, now); applyResult(s, j.id, r, now); };
    finish({findings: [${JSON.stringify(finding)}]});
    finish({findings: []});
    finish({findings: []});
    finish({confirmed: true});

    const controller = new AbortController();
    let capturedError = null;
    let stopRecord = null;
    await withProcessSignal(controller.signal, async () => {
      await runSteps({
        state: s,
        config: {models: DEFAULT_MODELS, adapter: {command: [process.execPath, '-e', '0']}},
        now: () => now,
        execute: (adapter, request, opts) => callCommand(adapter, request, {
          ...opts,
          timeoutMs: 10000,
          spawnProcess: () => {
            setTimeout(() => controller.abort(), 15);
            return child;
          }
        }).catch(err => { capturedError = err; throw err; })
      });
    }, {onStop: record => { stopRecord = record; }});

    const repair = s.jobs.find(j => j.kind === 'repair');
    const reconcile = s.jobs.find(j => j.kind === 'reconcile' && j.originalJobId === repair.id);
    console.log(JSON.stringify({
      sigterms,
      kills: child.kills,
      errorMessage: capturedError?.message ?? null,
      errorTermination: capturedError?.termination ?? null,
      status: s.status,
      reason: s.reason,
      processTermination: s.processTermination ?? null,
      repairStatus: repair?.status ?? null,
      reconcileStatus: reconcile?.status ?? null,
      stopProcesses: stopRecord?.processes ?? null
    }));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    timeout: 15000,
  });
  const out = JSON.parse(stdout);
  assert.deepEqual(out.sigterms, [-424242], 'graceful SIGTERM must be sent to the process group');
  assert.deepEqual(out.kills, [], 'exited guardian must not be signalled again after graceful exit');
  assert.equal(out.errorMessage, 'Adapter stopped: operation outcome may be unknown');
  assert.deepEqual(out.errorTermination, {
    pid: 424242,
    confirmed: false,
    scope: 'guardian',
    reason: 'guardian_cleanup_unverified',
  });
  assert.equal(out.status, 'awaiting_decision');
  assert.match(out.reason, /Adapter stopped: operation outcome may be unknown/);
  assert.match(out.reason, /process tree termination unconfirmed: guardian_cleanup_unverified/);
  assert.deepEqual(out.processTermination, {
    jobId: out.processTermination?.jobId,
    pid: 424242,
    confirmed: false,
    scope: 'guardian',
    reason: 'guardian_cleanup_unverified',
    at: out.processTermination?.at,
  });
  assert.equal(out.repairStatus, 'uncertain');
  assert.equal(out.reconcileStatus, 'pending');
  assert.equal(out.stopProcesses?.length, 1);
  assert.equal(out.stopProcesses[0].confirmed, false);
});

test('synchronous kill-close external stop via stopAllProcesses preserves error.termination', async () => {
  const child = fakeChild({
    pid: 999902,
    onKill: c => {
      c.exitCode = 1;
      c.emit('exit', 1, null);
      c.emit('close', 1, null);
      return true;
    },
  });
  let spawned;
  const ready = new Promise(resolve => {
    spawned = resolve;
  });
  const call = callCommand(
    node('0'),
    {},
    {
      timeoutMs: 10000,
      spawnProcess: () => {
        setImmediate(spawned);
        return child;
      },
    },
  ).then(
    () => null,
    e => e,
  );
  await ready;
  const outcomes = await stopAllProcesses();
  const error = await call;
  assert.ok(outcomes.length >= 1);
  assert.equal(error?.message, 'Adapter stopped: operation outcome may be unknown');
  assert.ok(error?.termination, 'error.termination must be attached even when child closes synchronously during kill');
  assert.equal(error.termination.pid, 999902);
  assert.equal(typeof error.termination.confirmed, 'boolean');
  assert.equal(typeof error.termination.scope, 'string');
  if (process.platform === 'win32') {
    assert.equal(error.termination.scope, 'job');
    assert.equal(error.termination.confirmed, true);
  }
});

test('POSIX graceful stop records confirmed:true for a process-group exit under 250 ms and falls back to forced kill past 250 ms', async () => {
  const script = `
    Object.defineProperty(process, 'platform', {value: 'linux'});
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {callCommand} = await import(${JSON.stringify(runnerUrl)});
    const {stopAllProcesses} = await import(${JSON.stringify(processUrl)});

    const makeChild = pid => {
      const c = new EventEmitter();
      c.pid = pid; c.exitCode = null; c.signalCode = null; c.kills = [];
      c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
      c.kill = sig => {
        c.kills.push(sig);
        if (sig === 'SIGINT' || sig === 'SIGKILL') {
          setTimeout(() => { c.exitCode = 130; c.emit('exit', 130, null); c.emit('close', 130, null); }, 10);
        }
        return true;
      };
      return c;
    };

    const fastChild = makeChild(515101);
    const stubbornChild = makeChild(515102);
    const realKill = process.kill.bind(process);
    const groupSignals = [];
    process.kill = (pid, sig) => {
      if (pid === -fastChild.pid && sig === 0) {
        if (fastChild.exitCode === null) return true;
        const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e;
      }
      if (pid === -fastChild.pid && sig === 'SIGTERM') {
        groupSignals.push([pid, sig]);
        setTimeout(() => { fastChild.exitCode = 143; fastChild.emit('exit', 143, null); fastChild.emit('close', 143, null); }, 20);
        return true;
      }
      if (pid === -stubbornChild.pid && sig === 0) {
        if (stubbornChild.exitCode === null) return true;
        const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e;
      }
      if (pid === -stubbornChild.pid && sig === 'SIGTERM') {
        groupSignals.push([pid, sig]);
        // Ignores SIGTERM: must fall back to requestTermination after 250 ms
        return true;
      }
      return realKill(pid, sig);
    };

    // Non-guardian launch (process-group scope) exits cleanly inside 250 ms -> confirmed: true
    let ready1;
    const r1 = new Promise(r => { ready1 = r; });
    const call1 = callCommand({command: [process.execPath, '-e', '0']}, {}, {
      timeoutMs: 10000,
      prepareLaunch: async () => [process.execPath, '-e', '0'],
      spawnProcess: () => { setImmediate(ready1); return fastChild; }
    }).then(() => null, e => e);
    await r1;
    await stopAllProcesses({graceful: true});
    const err1 = await call1;

    // Guardian launch ignores SIGTERM past 250 ms -> escalates to SIGINT and records termination
    let ready2;
    const r2 = new Promise(r => { ready2 = r; });
    const call2 = callCommand({command: [process.execPath, '-e', '0']}, {}, {
      timeoutMs: 10000,
      spawnProcess: () => { setImmediate(ready2); return stubbornChild; }
    }).then(() => null, e => e);
    await r2;
    await stopAllProcesses({graceful: true});
    const err2 = await call2;

    console.log(JSON.stringify({
      groupSignals,
      fast: {message: err1?.message, termination: err1?.termination, kills: fastChild.kills},
      stubborn: {message: err2?.message, termination: err2?.termination, kills: stubbornChild.kills}
    }));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    timeout: 15000,
  });
  const out = JSON.parse(stdout);
  assert.equal(out.fast.message, 'Adapter stopped: operation outcome may be unknown');
  assert.deepEqual(out.fast.termination, { pid: 515101, confirmed: true, scope: 'process-group' });
  assert.deepEqual(out.fast.kills, []);
  assert.equal(out.stubborn.message, 'Adapter stopped: operation outcome may be unknown');
  assert.deepEqual(out.stubborn.termination, {
    pid: 515102,
    confirmed: false,
    scope: 'guardian',
    reason: 'guardian_cleanup_unverified',
  });
  assert.deepEqual(out.stubborn.kills, ['SIGINT']);
});

// ---------------------------------------------------------------------------
// An adapter exit code 125 without JSON is not misread as a launcher failure
// ---------------------------------------------------------------------------
test('adapter exiting 125 without JSON is not misclassified as a containment launcher failure and never leaks stderr secrets', async () => {
  const secret = 'SUPER_SECRET_' + 'TOKEN_XYZ_98765';

  // 1. Adapter exits 125 with empty stdout and empty stderr
  const emptyErr = await callCommand(node('process.exit(125)'), {}, { timeoutMs: 10000 }).then(
    () => null,
    e => e,
  );
  assert.ok(emptyErr);
  assert.equal(emptyErr.message, 'Adapter must return one JSON object on stdout');
  assert.doesNotMatch(emptyErr.message, /process containment launcher failed/);

  // 2. Adapter exits 125 with non-JSON stdout
  const nonJsonErr = await callCommand(
    node("console.log('not json');process.exit(125)"),
    {},
    { timeoutMs: 10000 },
  ).then(
    () => null,
    e => e,
  );
  assert.ok(nonJsonErr);
  assert.equal(nonJsonErr.message, 'Adapter must return one JSON object on stdout');
  assert.doesNotMatch(nonJsonErr.message, /process containment launcher failed/);

  // 3. Adapter exits 125 with empty stdout and secret on stderr
  const secretErr = await callCommand(
    node(`console.error('Authorization: Bearer ${secret}');process.exit(125)`),
    {},
    { timeoutMs: 10000 },
  ).then(
    () => null,
    e => e,
  );
  assert.ok(secretErr);
  assert.equal(secretErr.message, 'Adapter must return one JSON object on stdout');
  assert.doesNotMatch(secretErr.message, /process containment launcher failed/);
  assert.equal(secretErr.message.includes(secret), false, 'stderr secret must never appear in error message');

  // 4. Adapter exits 125 with valid JSON still reports unsuccessful exit 125
  await assert.rejects(
    callCommand(node("console.log('{}');process.exit(125)"), {}, { timeoutMs: 10000 }),
    /^Error: Adapter exited unsuccessfully \(125\)$/,
  );

  // 5. Adapter exits 125 with quota JSON still returns quota response
  const quota = await callCommand(
    node(
      "console.log(JSON.stringify({error:{code:'quota_exceeded',retryAt:'2099-01-01T00:00:00Z'}}));process.exit(125)",
    ),
    {},
    { timeoutMs: 10000 },
  );
  assert.equal(quota.error.code, 'quota_exceeded');
});

test('real containment launcher exit 125 with launcher stderr sentinel IS reported as launcher failure', async () => {
  // Windows launcher sentinel
  const winSentinel =
    process.platform === 'win32'
      ? 'CHALKO Windows process containment unavailable.\r\n'
      : 'Contained program failed to start: ENOENT\n';

  const child = fakeChild({ pid: 999904 });
  const call = callCommand(
    node('0'),
    {},
    {
      timeoutMs: 5000,
      spawnProcess: () => {
        setImmediate(() => {
          child.stderr.write(winSentinel);
          child.exitCode = 125;
          child.emit('exit', 125, null);
          child.emit('close', 125, null);
        });
        return child;
      },
    },
  );
  await assert.rejects(call, /^Error: Adapter could not start: process containment launcher failed \(125\)$/);
  assert.equal(child.stderr.listenerCount('data'), 0, 'stderr listener must be removed on settle');

  // Overflowed stderr with sentinel appended must NOT be misclassified and must not retain large stderr
  const noisyChild = fakeChild({ pid: 999905 });
  const noisyCall = callCommand(
    node('0'),
    {},
    {
      timeoutMs: 5000,
      spawnProcess: () => {
        setImmediate(() => {
          noisyChild.stderr.write('secret-log-'.repeat(64) + winSentinel);
          noisyChild.exitCode = 125;
          noisyChild.emit('exit', 125, null);
          noisyChild.emit('close', 125, null);
        });
        return noisyChild;
      },
    },
  );
  await assert.rejects(noisyCall, /^Error: Adapter must return one JSON object on stdout$/);
});

test('POSIX guardian launcher failures (spawn error and invalid invocation) are distinguished from adapter exit 125', async () => {
  const script = `
    Object.defineProperty(process, 'platform', {value: 'linux'});
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {callCommand} = await import(${JSON.stringify(runnerUrl)});

    async function runCase(stderrText, stdoutText, code) {
      const child = new EventEmitter();
      child.pid = 999906;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      return callCommand({command: [process.execPath, '-e', '0']}, {}, {
        timeoutMs: 5000,
        spawnProcess: () => {
          setImmediate(() => {
            if (stdoutText) child.stdout.write(stdoutText);
            if (stderrText) child.stderr.write(stderrText);
            child.exitCode = code;
            child.emit('exit', code, null);
            child.emit('close', code, null);
          });
          return child;
        }
      }).then(() => null, e => e.message);
    }

    console.log(JSON.stringify({
      spawnError: await runCase('Contained program failed to start: ENOENT\\n', '', 125),
      unavailable: await runCase('CHALKO POSIX process containment unavailable.\\n', '', 125),
      adapterOwn125: await runCase('token=secret123\\n', '', 125),
      adapterWithStdout125: await runCase('Contained program failed to start: ENOENT\\n', 'partial', 125)
    }));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    timeout: 15000,
  });
  const out = JSON.parse(stdout);
  assert.equal(out.spawnError, 'Adapter could not start: process containment launcher failed (125)');
  assert.equal(out.unavailable, 'Adapter could not start: process containment launcher failed (125)');
  assert.equal(out.adapterOwn125, 'Adapter must return one JSON object on stdout');
  assert.equal(out.adapterWithStdout125, 'Adapter must return one JSON object on stdout');

  // Verify real posix-guardian.mjs emits the launcher sentinel on invalid invocation
  const guardianExit = await new Promise(resolve => {
    let stderr = '',
      stdoutText = '';
    const g = spawn(process.execPath, [posixGuardianPath], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    g.stdout.on('data', d => {
      stdoutText += d;
    });
    g.stderr.on('data', d => {
      stderr += d;
    });
    g.on('close', code => resolve({ code, stdout: stdoutText, stderr }));
  });
  assert.equal(guardianExit.code, 125);
  assert.equal(guardianExit.stdout, '');
  assert.equal(
    isContainmentLauncherFailure(guardianExit.code, guardianExit.stdout, guardianExit.stderr, false, 'linux'),
    true,
  );

  // Direct unit checks for isContainmentLauncherFailure
  assert.equal(
    isContainmentLauncherFailure(125, '', 'CHALKO Windows process containment unavailable.\r\n', false, 'win32'),
    true,
  );
  assert.equal(
    isContainmentLauncherFailure(125, '', 'Contained program failed to start: ENOENT\n', false, 'win32'),
    false,
  );
  assert.equal(
    isContainmentLauncherFailure(125, '', 'Contained program failed to start: EACCES\n', false, 'linux'),
    true,
  );
  assert.equal(isContainmentLauncherFailure(125, '', '', false, 'win32'), false);
  assert.equal(isContainmentLauncherFailure(125, '', 'Bearer secret', false, 'linux'), false);
  assert.equal(
    isContainmentLauncherFailure(125, 'x', 'CHALKO Windows process containment unavailable.\r\n', false, 'win32'),
    false,
  );
  assert.equal(
    isContainmentLauncherFailure(125, '', 'CHALKO Windows process containment unavailable.\r\n', true, 'win32'),
    false,
  );
  assert.equal(
    isContainmentLauncherFailure(1, '', 'CHALKO Windows process containment unavailable.\r\n', false, 'win32'),
    false,
  );
});

// ---------------------------------------------------------------------------
// Backward compatibility: legacy checkpoints, recoverRun, processTermination
// ---------------------------------------------------------------------------
test('legacy checkpoint without processTermination loads, recovers running repair, and persists new processTermination cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-legacy-termination-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'run.json');

  // 1. Legacy checkpoint (no processTermination field) with a running repair job
  const now = 1700000000000;
  const legacy = stateAtRepair(now);
  const repair = nextJob(legacy, now);
  claimJob(legacy, repair.id, now, DEFAULT_MODELS);
  assert.equal(repair.status, 'running');
  assert.equal('processTermination' in legacy, false);
  await saveState(statePath, legacy);

  const recovered = await loadState(statePath);
  assert.equal(recovered.processTermination, undefined);
  const recoveredRepair = recovered.jobs.find(j => j.id === repair.id);
  assert.equal(recoveredRepair.status, 'uncertain');
  assert.ok(
    recovered.jobs.some(j => j.kind === 'reconcile' && j.originalJobId === repair.id && j.status === 'pending'),
  );

  // 2. Checkpoint with processTermination (both confirmed and unconfirmed) round-trips through saveState/loadState/recoverRun
  const s = stateAtRepair(now);
  await runSteps({
    state: s,
    config: { models: DEFAULT_MODELS, adapter: { command: ['adapter'] } },
    now: () => now,
    save: st => saveState(statePath, st),
    execute: async () => {
      const err = Error('Adapter stopped: operation outcome may be unknown');
      err.termination = { pid: 5151, confirmed: true, scope: 'job' };
      throw err;
    },
  });
  assert.equal(s.status, 'awaiting_decision');
  assert.equal(s.reason, 'Adapter stopped: operation outcome may be unknown');
  assert.deepEqual(s.processTermination, {
    jobId: s.jobs.find(j => j.kind === 'repair').id,
    pid: 5151,
    confirmed: true,
    scope: 'job',
    reason: null,
    at: new Date(now).toISOString(),
  });

  const reloaded = await loadState(statePath);
  assert.deepEqual(reloaded.processTermination, s.processTermination);
  assert.equal(reloaded.status, 'awaiting_decision');
  assert.equal(recoverRun(reloaded, now).processTermination.pid, 5151);

  // Must not auto-redispatch interrupted repair
  let dispatches = 0;
  await runSteps({
    state: reloaded,
    config: { models: DEFAULT_MODELS, adapter: { command: ['adapter'] } },
    execute: async () => {
      dispatches++;
      return {};
    },
  });
  assert.equal(dispatches, 0);

  // 3. Legacy checkpoint with running scan job recovers to pending without processTermination
  const scanLegacy = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'Area' }] }, now);
  const scanJob = nextJob(scanLegacy, now);
  claimJob(scanLegacy, scanJob.id, now, DEFAULT_MODELS);
  await saveState(statePath, scanLegacy);
  const recoveredScan = await loadState(statePath);
  assert.equal(recoveredScan.processTermination, undefined);
  assert.equal(recoveredScan.jobs.find(j => j.id === scanJob.id).status, 'pending');

  // 4. Unconfirmed processTermination also round-trips cleanly and keeps caution in reason
  const unconfirmed = stateAtRepair(now);
  await runSteps({
    state: unconfirmed,
    config: { models: DEFAULT_MODELS, adapter: { command: ['adapter'] } },
    now: () => now,
    save: st => saveState(statePath, st),
    execute: async () => {
      const err = Error('Adapter stopped: operation outcome may be unknown');
      err.termination = { pid: 6161, confirmed: false, scope: 'guardian', reason: 'guardian_cleanup_unverified' };
      throw err;
    },
  });
  assert.match(unconfirmed.reason, /process tree termination unconfirmed: guardian_cleanup_unverified/);
  const reloadedUnconfirmed = await loadState(statePath);
  assert.deepEqual(reloadedUnconfirmed.processTermination, unconfirmed.processTermination);
  assert.equal(reloadedUnconfirmed.processTermination.confirmed, false);
  assert.equal(reloadedUnconfirmed.processTermination.reason, 'guardian_cleanup_unverified');
});
