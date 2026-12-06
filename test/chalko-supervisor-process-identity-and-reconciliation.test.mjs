import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROCESS_IDENTITY_SCHEMA,
  isValidProcessIdentity,
  inspectProcessIdentity,
  currentProcessIdentity,
  verifyProcessOwnership,
} from '../scripts/lib/process-identity.mjs';
import { ownCheckpoint, inspectCheckpointLock, reconcileCheckpointLock } from '../scripts/lib/checkpoint-lock.mjs';
import {
  supervisorStatus,
  startSupervisor,
  stopSupervisor,
  runSupervisor,
  reconcileSupervisorTermination,
} from '../scripts/chalko/supervisor.mjs';
import { supervisorRecoveryBlock } from '../scripts/chalko/process-recovery.mjs';
import { createTask, saveTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { parseArguments, main as runCliMain } from '../scripts/chalko.mjs';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const delay = ms => new Promise(done => setTimeout(done, ms));

async function makeTempDir(t, prefix = 'chalko-process-identity-', beforeRemove = null) {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const dir = await realpath(raw);
  t.after(async () => {
    if (typeof beforeRemove === 'function') await beforeRemove(dir);
    const rel = relative(resolve(tmpdir()), resolve(dir));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  return dir;
}

async function makeProject(t, { taskStatus = 'pending', retryAt = null, pendingMutation = false } = {}) {
  const root = await makeTempDir(t, 'chalko-process-identity-proj-', async dir => {
    try {
      await stopSupervisor(dir);
    } catch {}
  });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'f2-fixture', private: true, scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'index.mjs'), 'export const value = 1;\n');
  const task = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  if (taskStatus !== 'pending' || retryAt || pendingMutation) {
    task.status = taskStatus;
    if (retryAt) task.retryAt = retryAt;
    if (pendingMutation) {
      task.pendingMutation = true;
      task.active = { kind: 'repair' };
    }
    await saveTask(task);
  }
  await mkdir(join(root, '.chalko', 'supervisor'), { recursive: true });
  return { root, task };
}

async function spawnLiveChild(t) {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((ok, fail) => {
    child.once('error', fail);
    child.stdout.once('data', ok);
    child.once('exit', () => fail(Error('Child exited prematurely')));
  });
  t.after(async () => {
    try {
      child.stdout?.destroy();
    } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(done => child.once('close', done));
      try {
        child.kill('SIGKILL');
      } catch {}
      await Promise.race([closed, delay(3000)]);
    }
  });
  return child;
}

async function spawnDeadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  await new Promise((ok, fail) => {
    child.once('error', fail);
    child.once('close', ok);
  });
  return child.pid;
}

// On Linux the observer records the boot id, so a synthetic identity of this host carries the real one.
const hostBootId =
  process.platform === 'linux'
    ? (() => {
        try {
          return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        } catch {
          return undefined;
        }
      })()
    : undefined;
function makeIdentity(
  pid,
  { platform = process.platform, startTime = '1000', bootId = platform === 'linux' ? hostBootId : undefined } = {},
) {
  return {
    schema: PROCESS_IDENTITY_SCHEMA,
    platform,
    pid,
    startTime,
    ...(bootId ? { bootId } : {}),
  };
}

function makeSyntheticProbe(map) {
  return async pid => {
    if (Object.hasOwn(map, pid)) {
      const entry = map[pid];
      return typeof entry === 'function' ? await entry(pid) : entry;
    }
    if (pid === process.pid) {
      return { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: 'self-999' }) };
    }
    return { exists: false, state: 'dead', reason: 'esrch' };
  };
}

// ============================================================================
// 1. process-identity.mjs unit & contract tests
// ============================================================================

test('process-identity validates schema/shape and caches currentProcessIdentity', async t => {
  assert.equal(PROCESS_IDENTITY_SCHEMA, 1);

  const valid = makeIdentity(process.pid, { startTime: '123456789' });
  assert.equal(isValidProcessIdentity(valid, process.pid), true);
  assert.equal(isValidProcessIdentity({ ...valid, bootId: 'boot-abc' }, process.pid), true);

  for (const bad of [
    null,
    undefined,
    [],
    'string',
    { ...valid, schema: 2 },
    { ...valid, platform: '' },
    { ...valid, pid: 0 },
    { ...valid, pid: -5 },
    { ...valid, pid: 1.5 },
    { ...valid, pid: 2147483648 },
    { ...valid, startTime: '' },
    { ...valid, startTime: 'x'.repeat(129) },
    { ...valid, bootId: '' },
    { ...valid, bootId: 'y'.repeat(129) },
  ]) {
    assert.equal(isValidProcessIdentity(bad), false, 'Should reject invalid identity: ' + JSON.stringify(bad));
  }
  assert.equal(isValidProcessIdentity(valid, process.pid + 1), false);

  const first = await currentProcessIdentity();
  assert.equal(isValidProcessIdentity(first, process.pid), true);
  const second = await currentProcessIdentity();
  assert.equal(second, first, 'Default currentProcessIdentity must be cached per process.pid');

  let probeCalls = 0;
  const custom = await currentProcessIdentity({
    probe: async pid => {
      probeCalls++;
      return { exists: true, state: 'identified', identity: makeIdentity(pid, { startTime: 'custom-1' }) };
    },
  });
  assert.equal(probeCalls, 1);
  assert.equal(custom.startTime, 'custom-1');

  const child = await spawnLiveChild(t);
  const inspectedChild = await inspectProcessIdentity(child.pid);
  assert.equal(inspectedChild.exists, true);
  assert.equal(inspectedChild.state, 'identified');
  assert.equal(isValidProcessIdentity(inspectedChild.identity, child.pid), true);

  const deadPid = await spawnDeadPid();
  const inspectedDead = await inspectProcessIdentity(deadPid);
  assert.equal(inspectedDead.exists, false);
  assert.equal(inspectedDead.state, 'dead');
  assert.equal(inspectedDead.reason, 'esrch');
});

test('verifyProcessOwnership handles all ownership states and edge cases accurately', async t => {
  const liveChild = await spawnLiveChild(t);
  const deadPid = await spawnDeadPid();

  // invalid_pid
  for (const badPid of [0, -1, 1.5, NaN, 2147483648, '123', null]) {
    const res = await verifyProcessOwnership(badPid, makeIdentity(123));
    assert.equal(res.status, 'invalid_pid');
    assert.equal(res.reason, 'invalid_pid');
    assert.equal(res.alive, false);
  }

  // invalid_recorded_identity (wrong PID or bad shape, keeps liveness check)
  const wrongPidRes = await verifyProcessOwnership(liveChild.pid, makeIdentity(liveChild.pid + 1));
  assert.equal(wrongPidRes.status, 'unverified');
  assert.equal(wrongPidRes.reason, 'invalid_recorded_identity');
  assert.equal(wrongPidRes.alive, true);

  const badShapeDead = await verifyProcessOwnership(deadPid, { schema: 1, pid: deadPid, startTime: '' });
  assert.equal(badShapeDead.status, 'unverified');
  assert.equal(badShapeDead.reason, 'invalid_recorded_identity');
  assert.equal(badShapeDead.alive, false);

  // dead (esrch)
  const deadRes = await verifyProcessOwnership(deadPid, makeIdentity(deadPid));
  assert.equal(deadRes.status, 'dead');
  assert.equal(deadRes.reason, 'esrch');
  assert.equal(deadRes.alive, false);

  // legacy missing recordedIdentity
  const legacyAlive = await verifyProcessOwnership(liveChild.pid, undefined);
  assert.equal(legacyAlive.status, 'unverified');
  assert.equal(legacyAlive.reason, 'missing_recorded_identity');
  assert.equal(legacyAlive.alive, true);

  const legacyDead = await verifyProcessOwnership(deadPid, undefined);
  assert.equal(legacyDead.status, 'dead');
  assert.equal(legacyDead.reason, 'esrch');
  assert.equal(legacyDead.alive, false);

  const legacyDenied = await verifyProcessOwnership(5555, undefined, {
    probe: async () => ({ exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' }),
  });
  assert.equal(legacyDenied.status, 'unverified');
  assert.equal(legacyDenied.reason, 'permission_denied');
  assert.equal(legacyDenied.alive, true);

  // inaccessible / permission_denied & probe_failed
  const deniedRes = await verifyProcessOwnership(5555, makeIdentity(5555), {
    probe: async () => ({ exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' }),
  });
  assert.equal(deniedRes.status, 'unverified');
  assert.equal(deniedRes.reason, 'permission_denied');
  assert.equal(deniedRes.alive, true);

  const failedRes = await verifyProcessOwnership(5555, makeIdentity(5555), {
    probe: async () => ({ exists: true, state: 'unverified', reason: 'probe_failed' }),
  });
  assert.equal(failedRes.status, 'unverified');
  assert.equal(failedRes.reason, 'probe_failed');
  assert.equal(failedRes.alive, true);

  // platform_mismatch
  const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32';
  const platformMismatch = await verifyProcessOwnership(5555, makeIdentity(5555, { platform: otherPlatform }), {
    probe: async () => ({
      exists: true,
      state: 'identified',
      identity: makeIdentity(5555, { platform: process.platform }),
    }),
  });
  assert.equal(platformMismatch.status, 'unverified');
  assert.equal(platformMismatch.reason, 'platform_mismatch');

  // Linux bootId mismatch -> pid_reused; one-sided bootId -> unverified
  const bootMismatch = await verifyProcessOwnership(
    5555,
    makeIdentity(5555, { platform: 'linux', startTime: '100', bootId: 'boot-1' }),
    {
      probe: async () => ({
        exists: true,
        state: 'identified',
        identity: makeIdentity(5555, { platform: 'linux', startTime: '100', bootId: 'boot-2' }),
      }),
    },
  );
  assert.equal(bootMismatch.status, 'pid_reused');
  assert.equal(bootMismatch.pidReused, true);

  const bootOneSided = await verifyProcessOwnership(
    5555,
    makeIdentity(5555, { platform: 'linux', startTime: '100', bootId: 'boot-1' }),
    {
      probe: async () => ({
        exists: true,
        state: 'identified',
        identity: makeIdentity(5555, { platform: 'linux', startTime: '100', bootId: null }),
      }),
    },
  );
  assert.equal(bootOneSided.status, 'unverified');

  // startTime mismatch -> pid_reused
  const reused = await verifyProcessOwnership(5555, makeIdentity(5555, { startTime: '1000' }), {
    probe: async () => ({ exists: true, state: 'identified', identity: makeIdentity(5555, { startTime: '2000' }) }),
  });
  assert.equal(reused.status, 'pid_reused');
  assert.equal(reused.pidReused, true);
  assert.equal(reused.alive, true);

  // exact match -> verified_alive
  const liveIdentity = (await inspectProcessIdentity(liveChild.pid)).identity;
  const verified = await verifyProcessOwnership(liveChild.pid, liveIdentity);
  assert.equal(verified.status, 'verified_alive');
  assert.equal(verified.verified, true);
  assert.equal(verified.alive, true);
  assert.equal(verified.pidReused, false);
});

// ============================================================================
// 2. checkpoint-lock.mjs tests
// ============================================================================

test('checkpoint lock reclaims PID-reused lock atomically without signalling PID and writes new processIdentity', async t => {
  const dir = await makeTempDir(t, 'chalko-process-identity-lock-reuse-');
  const checkpointPath = join(dir, 'task.json');
  const liveChild = await spawnLiveChild(t);
  const stalePid = liveChild.pid;

  const staleLock = {
    pid: stalePid,
    nonce: 'stale-reuse-nonce',
    processIdentity: makeIdentity(stalePid, { startTime: '1000' }),
  };
  await writeFile(checkpointPath + '.lock', JSON.stringify(staleLock));

  const observedStale = [];
  const inspectProcess = makeSyntheticProbe({
    [stalePid]: { exists: true, state: 'identified', identity: makeIdentity(stalePid, { startTime: '2000' }) },
  });

  const inspectionBefore = await inspectCheckpointLock(checkpointPath, { inspectProcess });
  assert.equal(inspectionBefore.status, 'pid_reused');
  assert.equal(inspectionBefore.pidAlive, true);
  assert.equal(inspectionBefore.ownerVerified, false);
  assert.equal(inspectionBefore.pidReused, true);

  const release = await ownCheckpoint(checkpointPath, {
    inspectProcess,
    onStaleOwner: async info => {
      observedStale.push(info);
    },
  });
  t.after(async () => {
    try {
      await release();
    } catch {}
  });

  assert.equal(observedStale.length, 1);
  assert.equal(observedStale[0].pid, stalePid);
  // The unrelated live process that reused stalePid must NOT be signalled or killed.
  assert.equal(liveChild.exitCode, null);
  assert.equal(liveChild.signalCode, null);
  process.kill(liveChild.pid, 0);

  const newOwner = JSON.parse(await readFile(checkpointPath + '.lock', 'utf8'));
  assert.equal(newOwner.pid, process.pid);
  assert.equal(isValidProcessIdentity(newOwner.processIdentity, process.pid), true);

  await release();
  await assert.rejects(access(checkpointPath + '.lock'), { code: 'ENOENT' });
});

test('checkpoint lock fails closed on permission_denied and probe_failed across .lock, .lock.recovery, and .reap', async t => {
  const dir = await makeTempDir(t, 'chalko-process-identity-lock-perm-');
  const deadPid = await spawnDeadPid();

  for (const probeResult of [
    { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' },
    { exists: true, state: 'unverified', reason: 'probe_failed' },
  ]) {
    const pathA = join(dir, 'lock-' + probeResult.reason + '.json');
    const lockBytes = JSON.stringify({ pid: 77777, nonce: 'n1', processIdentity: makeIdentity(77777) });
    await writeFile(pathA + '.lock', lockBytes);
    const probe = makeSyntheticProbe({
      77777: probeResult,
      [deadPid]: { exists: false, state: 'dead', reason: 'esrch' },
    });
    await assert.rejects(ownCheckpoint(pathA, { inspectProcess: probe }), /already owned|unverified/i);
    assert.equal(await readFile(pathA + '.lock', 'utf8'), lockBytes);

    // .lock.recovery guard unverified -> preserved untouched
    const pathB = join(dir, 'rec-' + probeResult.reason + '.json');
    const deadLockBytes = JSON.stringify({ pid: deadPid, nonce: 'dead-n', processIdentity: makeIdentity(deadPid) });
    const recBytes = JSON.stringify({ pid: 77777, nonce: 'rec-n', processIdentity: makeIdentity(77777) });
    await writeFile(pathB + '.lock', deadLockBytes);
    await writeFile(pathB + '.lock.recovery', recBytes);
    await assert.rejects(ownCheckpoint(pathB, { inspectProcess: probe }), /recovery guard/i);
    assert.equal(await readFile(pathB + '.lock', 'utf8'), deadLockBytes);
    assert.equal(await readFile(pathB + '.lock.recovery', 'utf8'), recBytes);

    // .lock.recovery.reap guard unverified / present -> preserved untouched
    const pathC = join(dir, 'reap-' + probeResult.reason + '.json');
    const reapBytes = JSON.stringify({ pid: 77777, nonce: 'reap-n', processIdentity: makeIdentity(77777) });
    await writeFile(pathC + '.lock', deadLockBytes);
    await writeFile(pathC + '.lock.recovery', deadLockBytes);
    await writeFile(pathC + '.lock.recovery.reap', reapBytes);
    await assert.rejects(ownCheckpoint(pathC, { inspectProcess: probe }), /recovery guard/i);
    assert.equal(await readFile(pathC + '.lock', 'utf8'), deadLockBytes);
    assert.equal(await readFile(pathC + '.lock.recovery', 'utf8'), deadLockBytes);
    assert.equal(await readFile(pathC + '.lock.recovery.reap', 'utf8'), reapBytes);
  }
});

test('legacy checkpoint lock (no processIdentity) auto-reclaims dead PID and requires explicit matched reconciliation for alive PID', async t => {
  const dir = await makeTempDir(t, 'chalko-process-identity-lock-legacy-');
  const deadPid = await spawnDeadPid();
  const liveChild = await spawnLiveChild(t);

  // Dead legacy lock -> auto-reclaimed
  const deadPath = join(dir, 'legacy-dead.json');
  await writeFile(deadPath + '.lock', JSON.stringify({ pid: deadPid, nonce: 'legacy-dead' }));
  const relDead = await ownCheckpoint(deadPath);
  assert.equal(JSON.parse(await readFile(deadPath + '.lock', 'utf8')).pid, process.pid);
  await relDead();

  // Alive legacy lock -> refused by default, inspectCheckpointLock reports unverified
  const livePath = join(dir, 'legacy-live.json');
  const liveLock = { pid: liveChild.pid, nonce: 'legacy-live-nonce' };
  const liveBytes = JSON.stringify(liveLock);
  await writeFile(livePath + '.lock', liveBytes);

  const info = await inspectCheckpointLock(livePath);
  assert.equal(info.status, 'unverified');
  assert.equal(info.pidAlive, true);
  assert.equal(info.ownerVerified, false);
  assert.equal(info.reason, 'missing_recorded_identity');

  await assert.rejects(ownCheckpoint(livePath), /already owned|unverified/i);
  assert.equal(await readFile(livePath + '.lock', 'utf8'), liveBytes);

  // Mismatched expectedPid/expectedNonce refuses
  await assert.rejects(
    reconcileCheckpointLock(livePath, {
      expectedPid: liveChild.pid,
      expectedNonce: 'wrong-nonce',
      operatorConfirmed: true,
      allowAmbiguousOwnership: true,
    }),
    /does not match/i,
  );
  await assert.rejects(
    ownCheckpoint(livePath, {
      reconcileUnverifiedOwner: { expectedPid: liveChild.pid + 1, expectedNonce: 'legacy-live-nonce' },
    }),
    /already owned|unverified/i,
  );
  assert.equal(await readFile(livePath + '.lock', 'utf8'), liveBytes);

  // Missing explicit confirmation refuses
  await assert.rejects(
    reconcileCheckpointLock(livePath, {
      expectedPid: liveChild.pid,
      expectedNonce: 'legacy-live-nonce',
      operatorConfirmed: true,
      allowAmbiguousOwnership: false,
    }),
    /confirmation|opt-in/i,
  );

  // Exact match reconciles safely
  const rec = await reconcileCheckpointLock(livePath, {
    expectedPid: liveChild.pid,
    expectedNonce: 'legacy-live-nonce',
    operatorConfirmed: true,
    allowAmbiguousOwnership: true,
  });
  assert.equal(rec.reconciled, true);
  assert.equal(rec.previousStatus, 'unverified');
  await assert.rejects(access(livePath + '.lock'), { code: 'ENOENT' });

  // NEVER reconciles a verified_alive lock!
  const verifiedPath = join(dir, 'verified-live.json');
  const verifiedRelease = await ownCheckpoint(verifiedPath);
  t.after(async () => {
    try {
      await verifiedRelease();
    } catch {}
  });
  const verifiedLock = JSON.parse(await readFile(verifiedPath + '.lock', 'utf8'));
  await assert.rejects(
    reconcileCheckpointLock(verifiedPath, {
      expectedPid: verifiedLock.pid,
      expectedNonce: verifiedLock.nonce,
      operatorConfirmed: true,
      allowAmbiguousOwnership: true,
    }),
    /verified running controller/i,
  );
  await assert.rejects(
    ownCheckpoint(verifiedPath, {
      reconcileUnverifiedOwner: { expectedPid: verifiedLock.pid, expectedNonce: verifiedLock.nonce },
    }),
    /running controller/i,
  );
  assert.equal(JSON.parse(await readFile(verifiedPath + '.lock', 'utf8')).nonce, verifiedLock.nonce);
});

test('TOCTOU race: two concurrent ownCheckpoint callers vs third caller swap never unlink replacement live lock or recovery', async t => {
  const dir = await makeTempDir(t, 'chalko-process-identity-lock-toctou-');
  const checkpointPath = join(dir, 'race.json');
  const deadPid = await spawnDeadPid();
  const liveChild = await spawnLiveChild(t);
  const liveIdentity = (await inspectProcessIdentity(liveChild.pid)).identity;

  const staleLock = {
    pid: deadPid,
    nonce: 'stale-initial',
    processIdentity: makeIdentity(deadPid, { startTime: '100' }),
  };
  await writeFile(checkpointPath + '.lock', JSON.stringify(staleLock));

  let probeStartedCount = 0;
  let releaseProbes;
  const bothProbing = new Promise(done => {
    const wait = () => {
      if (++probeStartedCount === 2) done();
    };
    releaseProbes = { wait, gate: null };
  });
  let unblockProbes;
  releaseProbes.gate = new Promise(done => {
    unblockProbes = done;
  });

  const delayedProbe = async pid => {
    if (pid === deadPid) {
      releaseProbes.wait();
      await releaseProbes.gate;
      return { exists: true, state: 'identified', identity: makeIdentity(deadPid, { startTime: '999' }) };
    }
    if (pid === liveChild.pid) {
      return { exists: true, state: 'identified', identity: liveIdentity };
    }
    return { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: 'self' }) };
  };

  const c1 = ownCheckpoint(checkpointPath, { inspectProcess: delayedProbe });
  const c2 = ownCheckpoint(checkpointPath, { inspectProcess: delayedProbe });

  await bothProbing;
  // Third caller swaps .lock with a brand new verified_alive owner before probes resolve!
  const thirdLock = { pid: liveChild.pid, nonce: 'third-live-owner', processIdentity: liveIdentity };
  const thirdBytes = JSON.stringify(thirdLock);
  await writeFile(checkpointPath + '.lock', thirdBytes);
  unblockProbes();

  const settled = await Promise.allSettled([c1, c2]);
  assert.equal(
    settled.filter(r => r.status === 'fulfilled').length,
    0,
    'Neither stale observer may win after replacement',
  );
  assert.equal(
    await readFile(checkpointPath + '.lock', 'utf8'),
    thirdBytes,
    'Replacement live lock must remain untouched',
  );
  await assert.rejects(access(checkpointPath + '.lock.recovery'), { code: 'ENOENT' });
});

// ============================================================================
// 3. supervisor.mjs, process-recovery.mjs, chalko.mjs tests
// ============================================================================

test('active journal.pid reused: supervisorStatus reports interrupted/pid_reused, startSupervisor recovers, stopSupervisor skips stop.json and signalling', async t => {
  const { root, task } = await makeProject(t, {
    taskStatus: 'waiting_limit',
    retryAt: new Date(Date.now() + 3600000).toISOString(),
  });

  const impostor = await spawnLiveChild(t);
  const statePath = join(root, '.chalko', 'supervisor', 'state.json');
  const reusedJournal = {
    schema: 1,
    root,
    taskId: task.id,
    pid: impostor.pid,
    processIdentity: makeIdentity(impostor.pid, { startTime: '1000' }),
    processLifetimeOwned: true,
    nonce: 'reused-sup-nonce',
    phase: 'waiting_limit',
    childPid: null,
    childLaunchPending: false,
    childExit: { pid: impostor.pid, code: 2, signal: null, observedAt: new Date().toISOString() },
  };
  await writeFile(statePath, JSON.stringify(reusedJournal));

  const status = await supervisorStatus(root);
  assert.equal(status.running, false);
  assert.equal(status.pidAlive, true);
  assert.equal(status.ownerVerified, false);
  assert.equal(status.pidReused, true);
  assert.equal(status.ownershipStatus, 'pid_reused');
  assert.equal(status.phase, 'interrupted');
  assert.equal(status.ownershipAmbiguous, false);

  // stopSupervisor must return immediately without writing stop.json or signalling impostor
  const stopped = await stopSupervisor(root);
  assert.equal(stopped.pidReused, true);
  assert.equal(stopped.running, false);
  await assert.rejects(access(join(root, '.chalko', 'supervisor', 'stop.json')), { code: 'ENOENT' });
  assert.equal(impostor.exitCode, null);
  assert.equal(impostor.signalCode, null);

  // startSupervisor recovers cleanly into a new supervisor instead of returning alreadyRunning: true
  const started = await startSupervisor(root);
  assert.equal(started.alreadyRunning, undefined);
  assert.notEqual(started.pid, impostor.pid);
  assert.equal(started.ownerVerified, true);
  assert.equal(impostor.exitCode, null);

  // Quota wait state on task.json preserved!
  const savedTask = await readTaskSnapshot(root);
  assert.equal(savedTask.status, 'waiting_limit');
  assert.equal(savedTask.retryAt, task.retryAt);
});

test('recorded journal.childPid reused: runSupervisor blocks until reconcile; reconcileSupervisorTermination succeeds without signalling reused childPid', async t => {
  const { root, task } = await makeProject(t);
  const unrelatedChild = await spawnLiveChild(t);
  const deadSupervisorPid = await spawnDeadPid();
  const statePath = join(root, '.chalko', 'supervisor', 'state.json');

  const journal = {
    schema: 1,
    root,
    taskId: task.id,
    pid: deadSupervisorPid,
    processIdentity: makeIdentity(deadSupervisorPid, { startTime: '500' }),
    processLifetimeOwned: true,
    nonce: 'child-reused-nonce',
    phase: 'blocked',
    childPid: unrelatedChild.pid,
    childProcessIdentity: makeIdentity(unrelatedChild.pid, { startTime: '1000' }),
    childLaunchPending: false,
    childTermination: {
      pid: unrelatedChild.pid,
      confirmed: false,
      scope: 'process-tree',
      reason: 'descendants_unverified',
    },
  };
  await writeFile(statePath, JSON.stringify(journal));

  let dispatched = false;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        dispatched = true;
        return { code: 0 };
      },
    }),
    /process tree|termination|reconcile|missing PID/i,
  );
  assert.equal(dispatched, false);

  const ack = await reconcileSupervisorTermination(root);
  assert.equal(ack.reconciled, true);
  assert.equal(ack.childPid, unrelatedChild.pid);
  assert.deepEqual(ack.childTermination, journal.childTermination);
  assert.equal(ack.terminationReconciliation.kind, 'operator-inspection');
  assert.equal(unrelatedChild.exitCode, null);
  assert.equal(unrelatedChild.signalCode, null);
  process.kill(unrelatedChild.pid, 0);

  // Now runSupervisor can restart and preserves previousChild history
  const restarted = await runSupervisor(root, {
    invoke: async () => {
      const s = await readTaskSnapshot(root);
      s.status = 'paused';
      await saveTask(s);
      return { code: 0 };
    },
  });
  assert.equal(restarted.phase, 'stopped');
  assert.equal(restarted.previousChild.pid, unrelatedChild.pid);
  assert.equal(restarted.previousChild.termination.confirmed, false);
});

test('permission_denied and probe_failed on journal.pid or journal.childPid fail closed across supervisorStatus, startSupervisor, stopSupervisor, recoveryBlock, and reconcile', async t => {
  for (const reason of ['permission_denied', 'probe_failed']) {
    for (const targetField of ['pid', 'childPid']) {
      const { root, task } = await makeProject(t);
      const deadPid = await spawnDeadPid();
      const blockedPid = 88888;
      const statePath = join(root, '.chalko', 'supervisor', 'state.json');

      const journal = {
        schema: 1,
        root,
        taskId: task.id,
        pid: targetField === 'pid' ? blockedPid : deadPid,
        processIdentity: makeIdentity(targetField === 'pid' ? blockedPid : deadPid, { startTime: '1000' }),
        processLifetimeOwned: true,
        nonce: 'ambiguous-' + targetField + '-' + reason,
        phase: targetField === 'pid' ? 'waiting_limit' : 'stopped',
        childPid: targetField === 'childPid' ? blockedPid : null,
        ...(targetField === 'childPid'
          ? { childProcessIdentity: makeIdentity(blockedPid, { startTime: '2000' }) }
          : {}),
        childLaunchPending: false,
      };
      await writeFile(statePath, JSON.stringify(journal));

      const probeResult =
        reason === 'permission_denied'
          ? { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' }
          : { exists: true, state: 'unverified', reason: 'probe_failed' };
      const inspectProcess = makeSyntheticProbe({
        [blockedPid]: probeResult,
        [deadPid]: { exists: false, state: 'dead', reason: 'esrch' },
      });

      const status = await supervisorStatus(root, { inspectProcess });
      assert.equal(status.phase, 'blocked');
      assert.equal(status.running, false);
      assert.equal(status.ownershipAmbiguous, true);
      assert.equal(status.ownerVerified, false);
      assert.equal(status.pidAlive, true);

      await assert.rejects(startSupervisor(root, { inspectProcess }), /unverified|ownership|blocked/i);

      const stopRes = await stopSupervisor(root, { inspectProcess });
      assert.equal(stopRes.stopRefused, true);
      assert.equal(stopRes.running, false);
      await assert.rejects(access(join(root, '.chalko', 'supervisor', 'stop.json')), { code: 'ENOENT' });

      const block = await supervisorRecoveryBlock(root, { inspectProcess });
      assert.ok(block);
      assert.equal(block.kind, 'supervisor_recovery_unresolved');

      await assert.rejects(reconcileSupervisorTermination(root, { inspectProcess }), /unverified|confirm/i);
    }
  }
});

test('legacy state.json (no processIdentity) recovers dead PID, blocks alive PID by default, requires --confirm-unverified-pid, and rejects verified_alive', async t => {
  const deadPid = await spawnDeadPid();
  const liveChild = await spawnLiveChild(t);

  // Legacy dead PID with ordinary childExit recovers in supervisorStatus
  {
    const { root, task } = await makeProject(t);
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'legacy-dead',
        pid: deadPid,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
        childExit: { pid: deadPid, code: 2, signal: null, observedAt: new Date().toISOString() },
      }),
    );
    const st = await supervisorStatus(root);
    assert.equal(st.phase, 'interrupted');
    assert.equal(st.running, false);
    assert.equal(st.pidAlive, false);
    assert.equal(await supervisorRecoveryBlock(root), null);
  }

  // Legacy alive PID blocks by default, reconciles only with confirmUnverifiedPid: true
  {
    const { root, task } = await makeProject(t);
    const childTermination = {
      pid: liveChild.pid,
      confirmed: false,
      scope: 'process-tree',
      reason: 'descendants_unverified',
    };
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'legacy-alive-nonce',
        pid: liveChild.pid,
        processLifetimeOwned: true,
        phase: 'waiting_limit',
        childPid: liveChild.pid,
        childLaunchPending: false,
        childTermination,
      }),
    );

    const st = await supervisorStatus(root);
    assert.equal(st.phase, 'blocked');
    assert.equal(st.ownershipAmbiguous, true);
    assert.equal(st.ownerVerified, false);
    assert.equal(st.pidAlive, true);

    // Default reconcile rejects
    await assert.rejects(reconcileSupervisorTermination(root), /unverified|confirm/i);

    // Explicit confirmUnverifiedPid reconciles exact (nonce, pid, childPid) without erasing receipts or promoting confirmed:false
    const ack = await reconcileSupervisorTermination(root, { confirmUnverifiedPid: true });
    assert.equal(ack.reconciled, true);
    assert.deepEqual(ack.childTermination, childTermination);
    assert.equal(ack.childTermination.confirmed, false);
    assert.equal(ack.childPid, liveChild.pid);
    assert.equal(ack.terminationReconciliation.unverifiedPidAcknowledged, true);
    assert.equal(ack.terminationReconciliation.acknowledgedSupervisorPid, liveChild.pid);
    assert.equal(ack.terminationReconciliation.acknowledgedChildPid, liveChild.pid);

    // After reconciliation, status & recovery unblock for that exact PID/nonce
    const stAfter = await supervisorStatus(root);
    assert.equal(stAfter.ownershipAmbiguous, false);
    assert.equal(stAfter.phase, 'interrupted');
    assert.equal(await supervisorRecoveryBlock(root), null);

    // If childPid changes in journal, old receipt no longer matches!
    const mutated = JSON.parse(await readFile(join(root, '.chalko', 'supervisor', 'state.json'), 'utf8'));
    mutated.childPid = process.pid;
    await writeFile(join(root, '.chalko', 'supervisor', 'state.json'), JSON.stringify(mutated));
    assert.ok(await supervisorRecoveryBlock(root));
  }

  // confirmUnverifiedPid: true STILL throws if ownership is verified_alive!
  {
    const { root, task } = await makeProject(t);
    const liveIdentity = (await inspectProcessIdentity(liveChild.pid)).identity;
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'verified-alive-nonce',
        pid: liveChild.pid,
        processIdentity: liveIdentity,
        processLifetimeOwned: true,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
      }),
    );
    await assert.rejects(
      reconcileSupervisorTermination(root, { confirmUnverifiedPid: true }),
      /still alive|stop it before reconciling/i,
    );
  }
});

test('CLI chalko supervisor reconcile --confirm-unverified-pid enforces strict parsing, TTY requirement, and reconciles on TTY', async t => {
  // Strict CLI argument parsing
  assert.equal(
    parseArguments(['supervisor', 'reconcile', '.', '--confirm-unverified-pid']).flags.confirmUnverifiedPid,
    true,
  );
  for (const badArgs of [
    ['supervisor', 'start', '.', '--confirm-unverified-pid'],
    ['supervisor', 'stop', '.', '--confirm-unverified-pid'],
    ['supervisor', 'status', '.', '--confirm-unverified-pid'],
    ['supervisor', 'reconcile', '.', '--confirm-unverified-pid', '--confirm-unverified-pid'],
  ]) {
    assert.throws(() => parseArguments(badArgs), /--confirm-unverified-pid|Duplicate/i);
  }

  const { root, task } = await makeProject(t);
  const liveChild = await spawnLiveChild(t);
  const statePath = join(root, '.chalko', 'supervisor', 'state.json');
  const original = JSON.stringify({
    schema: 1,
    root,
    taskId: task.id,
    nonce: 'cli-confirm-nonce',
    pid: liveChild.pid,
    processLifetimeOwned: true,
    phase: 'stopped',
    childPid: null,
    childLaunchPending: false,
  });
  await writeFile(statePath, original);

  // Non-TTY must fail closed (exit code 2) and leave state untouched
  const nonTty = await exec(
    process.execPath,
    [cliPath, 'supervisor', 'reconcile', root, '--confirm-unverified-pid', '--json'],
    {
      windowsHide: true,
      timeout: 10000,
    },
  ).catch(error => error);
  assert.equal(nonTty.code, 2);
  assert.match(nonTty.stderr, /trusted interactive terminal/i);
  assert.equal(await readFile(statePath, 'utf8'), original);

  // --background check also refuses ambiguous supervisor
  await assert.rejects(
    runCliMain(['audit', root, '--background', '--new', '--checks-only'], { stdin: { isTTY: true } }),
    /unverified|ownership|reconcile|supervisor/i,
  );

  // TTY accepts --confirm-unverified-pid and reconciles
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  let exitCode;
  try {
    exitCode = await runCliMain(['supervisor', 'reconcile', root, '--confirm-unverified-pid', '--json'], {
      stdin: { isTTY: true },
      stderr: { write: () => {} },
    });
  } finally {
    console.log = origLog;
  }
  assert.equal(exitCode, 0);
  const out = JSON.parse(logs.join('\n'));
  assert.equal(out.reconciled, true);
  assert.equal(out.terminationReconciliation.unverifiedPidAcknowledged, true);
  assert.equal(out.terminationReconciliation.acknowledgedSupervisorPid, liveChild.pid);
});

test('supervisorRecoveryBlock blocks active nativeInvocation/embeddedInvocation on pid_reused and permission_denied when processIdentity is present', async t => {
  const { root, task } = await makeProject(t);
  const statePath = join(root, '.chalko', 'supervisor', 'state.json');

  // Active nativeInvocation with processIdentity -> blocked on pid_reused and permission_denied
  const nativeJournal = {
    schema: 1,
    root,
    taskId: task.id,
    nonce: 'native-inv-nonce',
    pid: 44444,
    processIdentity: makeIdentity(44444, { startTime: '1000' }),
    phase: 'running',
    childPid: process.pid,
    childProcessIdentity: makeIdentity(process.pid, { startTime: 'self-1000' }),
    childLaunchPending: false,
  };
  await writeFile(statePath, JSON.stringify(nativeJournal));

  const reusedProbe = makeSyntheticProbe({
    44444: { exists: true, state: 'identified', identity: makeIdentity(44444, { startTime: '2000' }) },
    [process.pid]: {
      exists: true,
      state: 'identified',
      identity: makeIdentity(process.pid, { startTime: 'self-1000' }),
    },
  });
  assert.ok(
    await supervisorRecoveryBlock(root, {
      taskId: task.id,
      processId: process.pid,
      parentProcessId: 44444,
      inspectProcess: reusedProbe,
    }),
  );

  const deniedProbe = makeSyntheticProbe({
    44444: { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' },
    [process.pid]: {
      exists: true,
      state: 'identified',
      identity: makeIdentity(process.pid, { startTime: 'self-1000' }),
    },
  });
  assert.ok(
    await supervisorRecoveryBlock(root, {
      taskId: task.id,
      processId: process.pid,
      parentProcessId: 44444,
      inspectProcess: deniedProbe,
    }),
  );

  // Active embeddedInvocation with processIdentity -> blocked on pid_reused
  await writeFile(
    statePath,
    JSON.stringify({
      schema: 1,
      root,
      taskId: task.id,
      nonce: 'embedded-inv-nonce',
      pid: process.pid,
      processIdentity: makeIdentity(process.pid, { startTime: '1000' }),
      processLifetimeOwned: false,
      phase: 'running',
      childPid: null,
      childLaunchPending: true,
    }),
  );
  const embeddedReused = makeSyntheticProbe({
    [process.pid]: { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: '2000' }) },
  });
  assert.ok(
    await supervisorRecoveryBlock(root, {
      taskId: task.id,
      processId: process.pid,
      parentProcessId: 0,
      inspectProcess: embeddedReused,
    }),
  );

  // Legacy active nativeInvocation (no processIdentity) retains existing guard behavior
  await writeFile(
    statePath,
    JSON.stringify({
      schema: 1,
      root,
      taskId: task.id,
      nonce: 'legacy-native-nonce',
      pid: process.ppid,
      phase: 'running',
      childPid: process.pid,
      childLaunchPending: false,
    }),
  );
  assert.equal(
    await supervisorRecoveryBlock(root, { taskId: task.id, processId: process.pid, parentProcessId: process.ppid }),
    null,
  );
});

test('preserves pause, waiting_limit + retryAt, and interrupted-mutation reconciliation contracts', async t => {
  const future = new Date(Date.now() + 60000).toISOString();
  const { root, task } = await makeProject(t, { taskStatus: 'waiting_limit', retryAt: future });

  // Quota wait + pause inside runSupervisor
  let calls = 0,
    clock = Date.now();
  const result = await runSupervisor(root, {
    now: () => clock,
    sleep: async ms => {
      clock += ms;
      // Simulate user pause during quota wait
      const snap = await readTaskSnapshot(root);
      snap.status = 'paused';
      await saveTask(snap);
    },
    invoke: async () => {
      calls++;
      return { code: 0 };
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.phase, 'stopped');
  const pausedTask = await readTaskSnapshot(root);
  assert.equal(pausedTask.status, 'paused');
  assert.equal(pausedTask.retryAt, future);

  // Interrupted mutation (pendingMutation: true) blocks automatic resume
  pausedTask.status = 'pending';
  pausedTask.pendingMutation = true;
  pausedTask.active = { kind: 'repair' };
  await saveTask(pausedTask);
  const repairStop = await runSupervisor(root, {
    invoke: async () => {
      calls++;
      return { code: 0 };
    },
  });
  assert.equal(calls, 0);
  assert.equal(repairStop.phase, 'needs_review');
  assert.match(repairStop.reason, /reconciliation/i);
});

test('concurrent reconcileSupervisorTermination and startSupervisor callers race safely without duplicate owners or corrupted state', async t => {
  // Case A: two concurrent reconcileSupervisorTermination callers with delayed probe on unverified state
  {
    const { root, task } = await makeProject(t);
    const statePath = join(root, '.chalko', 'supervisor', 'state.json');
    const unverifiedPid = 66666;
    await writeFile(
      statePath,
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'concurrent-rec-nonce',
        pid: unverifiedPid,
        processLifetimeOwned: true,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
      }),
    );

    let seen = 0;
    let releaseBoth;
    const bothProbing = new Promise(done => {
      releaseBoth = done;
    });
    let unblock;
    const gate = new Promise(done => {
      unblock = done;
    });
    const delayedProbe = async pid => {
      if (pid === unverifiedPid) {
        if (++seen === 2) releaseBoth();
        await gate;
        return { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' };
      }
      return { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: 'self' }) };
    };

    const r1 = reconcileSupervisorTermination(root, { confirmUnverifiedPid: true, inspectProcess: delayedProbe });
    const r2 = reconcileSupervisorTermination(root, { confirmUnverifiedPid: true, inspectProcess: delayedProbe });
    await bothProbing;
    unblock();

    const settled = await Promise.allSettled([r1, r2]);
    const wins = settled.filter(r => r.status === 'fulfilled');
    assert.equal(wins.length, 1, 'At most one concurrent reconcileSupervisorTermination should win');
    assert.equal(wins[0].value.reconciled, true);
    const persisted = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(persisted.nonce, 'concurrent-rec-nonce');
    assert.equal(persisted.terminationReconciliation.unverifiedPidAcknowledged, true);
    await assert.rejects(access(join(root, '.chalko', 'supervisor', 'owner.json.lock')), { code: 'ENOENT' });
  }

  // Case B: two concurrent startSupervisor callers racing on a pid_reused state
  {
    const { root, task } = await makeProject(t, {
      taskStatus: 'waiting_limit',
      retryAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const impostor = await spawnLiveChild(t);
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'concurrent-start-nonce',
        pid: impostor.pid,
        processIdentity: makeIdentity(impostor.pid, { startTime: '1000' }),
        processLifetimeOwned: true,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
        childExit: { pid: impostor.pid, code: 2, signal: null, observedAt: new Date().toISOString() },
      }),
    );

    const settled = await Promise.allSettled([startSupervisor(root), startSupervisor(root)]);
    const fulfilled = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    assert.ok(fulfilled.length >= 1 && fulfilled.length <= 2);
    const startedNew = fulfilled.filter(v => !v.alreadyRunning);
    assert.equal(startedNew.length, 1, 'At most one concurrent startSupervisor may spawn a new supervisor');
    assert.notEqual(startedNew[0].pid, impostor.pid);
    for (const v of fulfilled) assert.equal(v.pid, startedNew[0].pid);
    const current = await supervisorStatus(root);
    assert.equal(current.pid, startedNew[0].pid);
    assert.equal(current.running, true);
    assert.equal(current.ownerVerified, true);
  }
});

test('win32 exiting/denied probe, start/stop after confirmUnverifiedPid, same-ms reconcile race, orphan identity, closed onChild probe', async t => {
  if (process.platform === 'win32') {
    // An elevated administrator (including GitHub's Windows runners) may read the System process.
    const { stdout } = await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      ],
      { windowsHide: true, timeout: 10000 },
    );
    assert.match(stdout.trim(), /^(True|False)$/);
    const system = await inspectProcessIdentity(4);
    if (stdout.trim() === 'True' && system.state === 'identified') {
      assert.ok(isValidProcessIdentity(system.identity, 4));
    } else {
      assert.equal(system.state, 'inaccessible');
      assert.equal(system.reason, 'permission_denied');
    }

    const shortChild = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),60)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const closed = new Promise(done => shortChild.once('close', done));
    const raceResult = await inspectProcessIdentity(shortChild.pid);
    await closed;
    assert.ok(
      ['identified', 'dead'].includes(raceResult.state),
      'Exiting process must not misclassify as permission_denied: ' + JSON.stringify(raceResult),
    );
  }

  // After reconcileSupervisorTermination({ confirmUnverifiedPid: true }), both stopSupervisor and startSupervisor succeed promptly
  {
    const { root, task } = await makeProject(t, {
      taskStatus: 'waiting_limit',
      retryAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const liveChild = await spawnLiveChild(t);
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'legacy-after-rec-nonce',
        pid: liveChild.pid,
        processLifetimeOwned: true,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
      }),
    );
    const ack = await reconcileSupervisorTermination(root, { confirmUnverifiedPid: true });
    assert.equal(ack.reconciled, true);

    const stopped = await stopSupervisor(root);
    assert.equal(stopped.running, false);
    assert.equal(stopped.processExitPending, undefined);
    await assert.rejects(access(join(root, '.chalko', 'supervisor', 'stop.json')), { code: 'ENOENT' });

    const restarted = await startSupervisor(root);
    assert.equal(restarted.alreadyRunning, undefined);
    assert.notEqual(restarted.pid, liveChild.pid);
    assert.equal(restarted.ownerVerified, true);
    assert.equal(liveChild.exitCode, null);
    assert.equal(liveChild.signalCode, null);
  }

  // Same-millisecond updatedAt monotonic advance + not_started concurrent journal creation guard
  {
    const { root, task } = await makeProject(t);
    const statePath = join(root, '.chalko', 'supervisor', 'state.json');
    const futureStamp = new Date(Date.now() + 5000).toISOString();
    const futureMs = Date.parse(futureStamp);
    const deadPid = await spawnDeadPid();
    await writeFile(
      statePath,
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'same-ms-nonce',
        pid: deadPid,
        processIdentity: makeIdentity(deadPid),
        processLifetimeOwned: true,
        phase: 'blocked',
        childPid: 99999998,
        childProcessIdentity: makeIdentity(99999998),
        childLaunchPending: false,
        childTermination: { pid: 99999998, confirmed: false, scope: 'process-tree', reason: 'descendants_unverified' },
        updatedAt: futureStamp,
      }),
    );
    const ack = await reconcileSupervisorTermination(root);
    assert.equal(ack.reconciled, true);
    assert.ok(Date.parse(ack.updatedAt) > futureMs, 'reconcile must strictly advance updatedAt past prior timestamp');

    // Re-reconcile using a deterministic clock pinned to equal futureStamp? Not needed: monotonic > priorMs already defeats same-ms ties.
    // Also verify not_started -> concurrent state.json appearance rejects cleanly
    const { root: rootNotStarted, task: task2 } = await makeProject(t);
    let injected = false;
    const raceProbe = async pid => {
      if (!injected && pid === process.pid) {
        injected = true;
        await writeFile(
          join(rootNotStarted, '.chalko', 'supervisor', 'state.json'),
          JSON.stringify({
            schema: 1,
            root: rootNotStarted,
            taskId: task2.id,
            nonce: 'appeared-mid-reconcile',
            pid: deadPid,
            processIdentity: makeIdentity(deadPid),
            phase: 'blocked',
            childPid: null,
            childLaunchPending: false,
          }),
        );
      }
      return { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: 'self-999' }) };
    };
    await assert.rejects(
      reconcileSupervisorTermination(rootNotStarted, { inspectProcess: raceProbe }),
      /changed concurrently/i,
    );
  }

  // Orphan/malformed/invalid owner & child PID/identity fail closed across recovery, status, stop, and reconcile
  {
    const deadPid = await spawnDeadPid();
    const cases = [
      {
        name: 'orphan processIdentity',
        patch: { pid: undefined, processIdentity: makeIdentity(12345), phase: 'stopped', childPid: null },
      },
      {
        name: 'invalid zero pid',
        patch: { pid: 0, phase: 'stopped', childPid: null },
      },
      {
        name: 'malformed processIdentity',
        patch: { pid: deadPid, processIdentity: { schema: 2, pid: deadPid }, phase: 'stopped', childPid: null },
      },
      {
        name: 'invalid non-numeric childPid',
        patch: { pid: deadPid, childPid: 'bad', phase: 'stopped' },
      },
    ];
    for (const c of cases) {
      const { root, task } = await makeProject(t);
      const payload = {
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'invalid-' + c.name,
        childLaunchPending: false,
        ...c.patch,
      };
      if (payload.pid === undefined) delete payload.pid;
      const statePath = join(root, '.chalko', 'supervisor', 'state.json');
      const raw = JSON.stringify(payload);
      await writeFile(statePath, raw);

      const block = await supervisorRecoveryBlock(root);
      assert.ok(block, c.name + ': supervisorRecoveryBlock must block');
      assert.match(block.reason, /invalid project, task or process evidence/i);

      const st = await supervisorStatus(root);
      assert.equal(st.phase, 'blocked', c.name + ': supervisorStatus must be blocked');
      assert.equal(st.ownershipAmbiguous, true, c.name + ': supervisorStatus must report ownershipAmbiguous');

      const stopped = await stopSupervisor(root);
      assert.equal(stopped.stopRefused, true, c.name + ': stopSupervisor must refuse');
      await assert.rejects(access(join(root, '.chalko', 'supervisor', 'stop.json')), { code: 'ENOENT' });

      await assert.rejects(reconcileSupervisorTermination(root), /unverified|invalid supervisor journal/i);
      await assert.rejects(
        reconcileSupervisorTermination(root, { confirmUnverifiedPid: true }),
        /invalid supervisor journal/i,
      );
      assert.equal(await readFile(statePath, 'utf8'), raw, c.name + ': state.json must remain untouched');
    }
  }

  // Unawaited onChild followed immediately by invoke rejection does not fire inspectProcessIdentity probe
  {
    const { root } = await makeProject(t);
    let childProbeCalls = 0;
    const customProbe = async pid => {
      if (pid === 77771) childProbeCalls++;
      if (pid === process.pid)
        return { exists: true, state: 'identified', identity: makeIdentity(process.pid, { startTime: 'self' }) };
      return { exists: false, state: 'dead', reason: 'esrch' };
    };
    await assert.rejects(
      runSupervisor(root, {
        inspectProcess: customProbe,
        invoke: async (_root, _stop, onChild) => {
          void onChild(77771);
          throw Error('immediate failure before await onChild');
        },
      }),
      /immediate failure/,
    );
    assert.equal(childProbeCalls, 0);
  }
});

test('pre-lock reconcile validation preserves unverified owner.json.lock and aligns journal receipt schema', async t => {
  // verified_alive supervisor with unverified childPid + unverified owner.json.lock must fail BEFORE touching owner.json.lock
  {
    const { root, task } = await makeProject(t);
    const supChild = await spawnLiveChild(t);
    const supIdentity = (await inspectProcessIdentity(supChild.pid)).identity;
    const unverifiedChildPid = 91919;
    const lockPath = join(root, '.chalko', 'supervisor', 'owner.json.lock');
    const lockBytes = JSON.stringify({ pid: supChild.pid, nonce: 'sup-lock-nonce' });
    await writeFile(lockPath, lockBytes);
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'sup-running-nonce',
        pid: supChild.pid,
        processIdentity: supIdentity,
        processLifetimeOwned: true,
        phase: 'running',
        childPid: unverifiedChildPid,
        childProcessIdentity: makeIdentity(unverifiedChildPid),
        childLaunchPending: false,
      }),
    );
    const probe = makeSyntheticProbe({
      [supChild.pid]: { exists: true, state: 'identified', identity: supIdentity },
      [unverifiedChildPid]: { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' },
    });
    await assert.rejects(
      reconcileSupervisorTermination(root, { confirmUnverifiedPid: true, inspectProcess: probe }),
      /still alive|stop it before reconciling/i,
    );
    assert.equal(await readFile(lockPath, 'utf8'), lockBytes, 'Pre-lock check must preserve owner.json.lock untouched');
  }

  // dead supervisor + verified_alive childPid OR invalid/moved journal with unverified owner.json.lock preserves lock untouched
  {
    const deadPid = await spawnDeadPid();
    const liveChild = await spawnLiveChild(t);
    const liveChildId = (await inspectProcessIdentity(liveChild.pid)).identity;

    for (const label of ['verified_child', 'invalid_pid', 'moved_root']) {
      const { root, task } = await makeProject(t);
      const lockPath = join(root, '.chalko', 'supervisor', 'owner.json.lock');
      const lockBytes = JSON.stringify({ pid: 92929, nonce: 'unverified-lock-' + label });
      await writeFile(lockPath, lockBytes);
      const payload =
        label === 'verified_child'
          ? {
              schema: 1,
              root,
              taskId: task.id,
              nonce: 'n-' + label,
              pid: deadPid,
              processIdentity: makeIdentity(deadPid),
              phase: 'stopped',
              childPid: liveChild.pid,
              childProcessIdentity: liveChildId,
              childLaunchPending: false,
            }
          : label === 'invalid_pid'
            ? {
                schema: 1,
                root,
                taskId: task.id,
                nonce: 'n-' + label,
                pid: 0,
                phase: 'stopped',
                childPid: null,
                childLaunchPending: false,
              }
            : {
                schema: 1,
                root: join(root, 'other-dir'),
                taskId: task.id,
                nonce: 'n-' + label,
                pid: deadPid,
                phase: 'stopped',
                childPid: null,
                childLaunchPending: false,
              };
      await writeFile(join(root, '.chalko', 'supervisor', 'state.json'), JSON.stringify(payload));
      const probe = makeSyntheticProbe({
        92929: { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' },
        [deadPid]: { exists: false, state: 'dead', reason: 'esrch' },
        [liveChild.pid]: { exists: true, state: 'identified', identity: liveChildId },
      });
      if (label === 'moved_root') {
        await assert.rejects(
          reconcileSupervisorTermination(root, { confirmUnverifiedPid: true, inspectProcess: probe }),
          /invalid supervisor journal/i,
        );
      } else {
        await assert.rejects(
          reconcileSupervisorTermination(root, { confirmUnverifiedPid: true, inspectProcess: probe }),
          /alive|invalid supervisor journal/i,
        );
      }
      assert.equal(
        await readFile(lockPath, 'utf8'),
        lockBytes,
        label + ': owner.json.lock must be preserved untouched',
      );
    }
  }

  // Symmetry for empty/unknown journal fields & malformed terminationReconciliation metadata
  {
    const deadPid = await spawnDeadPid();
    for (const badField of [{ nonce: '' }, { taskId: '' }, { phase: 'invented_phase' }]) {
      const { root, task } = await makeProject(t);
      const statePath = join(root, '.chalko', 'supervisor', 'state.json');
      const lockPath = join(root, '.chalko', 'supervisor', 'owner.json.lock');
      await writeFile(lockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-lock' }));
      const raw = JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'sym-nonce',
        pid: deadPid,
        phase: 'stopped',
        childPid: null,
        childLaunchPending: false,
        ...badField,
      });
      await writeFile(statePath, raw);
      await assert.rejects(reconcileSupervisorTermination(root), /invalid supervisor journal/i);
      assert.equal(await readFile(statePath, 'utf8'), raw);
      assert.ok(await readFile(lockPath, 'utf8'));
    }

    // Malformed terminationReconciliation (e.g. bad acknowledgedSupervisorPid or unverifiedPidAcknowledged: 'yes') must not unblock ownership
    const { root, task } = await makeProject(t);
    const liveChild = await spawnLiveChild(t);
    await writeFile(
      join(root, '.chalko', 'supervisor', 'state.json'),
      JSON.stringify({
        schema: 1,
        root,
        taskId: task.id,
        nonce: 'bad-rec-nonce',
        pid: liveChild.pid,
        phase: 'waiting_limit',
        childPid: null,
        childLaunchPending: false,
        terminationReconciliation: {
          kind: 'operator-inspection',
          nonce: 'bad-rec-nonce',
          taskId: task.id,
          inspectedAt: new Date().toISOString(),
          unverifiedPidAcknowledged: 'yes',
          acknowledgedSupervisorPid: liveChild.pid,
        },
      }),
    );
    const st = await supervisorStatus(root);
    assert.equal(st.phase, 'blocked');
    assert.equal(st.ownershipAmbiguous, true);
    assert.ok(await supervisorRecoveryBlock(root));
  }
});
