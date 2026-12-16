import { spawn } from 'node:child_process';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { replaceFile } from '../../src/platform/atomic-replace.mjs';
import { ownCheckpoint, inspectCheckpointLock } from '../lib/checkpoint-lock.mjs';
import {
  currentProcessIdentity,
  inspectProcessIdentity,
  isValidProcessIdentity,
  verifyProcessOwnership,
} from '../lib/process-identity.mjs';
import { readTaskSnapshot, loadTask, saveTask, statusReport, privateDirectory } from './harness.mjs';
import { terminateProcessTree } from './process.mjs';
import { supervisorRecoveryBlock } from './process-recovery.mjs';

const cli = fileURLToPath(new URL('../chalko.mjs', import.meta.url));
const entry = fileURLToPath(new URL('./supervisor-entry.mjs', import.meta.url));
const delay = ms => new Promise(done => setTimeout(done, ms));
const MAX_PID = 2147483647;
const isValidPid = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_PID;
const isBoundedString = (value, max = 200) => typeof value === 'string' && value.length > 0 && value.length <= max;
const TERMINAL_PHASES = new Set(['stopped', 'complete', 'needs_review', 'blocked', 'failed']);
const ALL_PHASES = new Set(['starting', 'running', 'waiting_limit', 'recovering', ...TERMINAL_PHASES]);

function diagnosticFailure(error) {
  const names = new Set([
    'Error',
    'TypeError',
    'RangeError',
    'SyntaxError',
    'ReferenceError',
    'AggregateError',
    'URIError',
    'EvalError',
  ]);
  const codes = new Set([
    'ENOENT',
    'EACCES',
    'EPERM',
    'EEXIST',
    'EISDIR',
    'ENOTDIR',
    'EBUSY',
    'ENOSPC',
    'EMFILE',
    'ENFILE',
    'EROFS',
    'EIO',
    'ETIMEDOUT',
    'ENOTEMPTY',
    'ERR_INVALID_ARG_TYPE',
  ]);
  const syscalls = new Set([
    'read',
    'write',
    'open',
    'close',
    'rename',
    'unlink',
    'stat',
    'lstat',
    'mkdir',
    'rmdir',
    'scandir',
    'readlink',
    'realpath',
    'kill',
    'spawn',
  ]);
  const frames = [],
    marker = import.meta.url + ':',
    stack = typeof error?.stack === 'string' ? error.stack.slice(0, 12000) : '';
  for (const line of stack.split('\n')) {
    const at = line.lastIndexOf(marker);
    if (at < 0) continue;
    const m = /^(\d{1,7}):(\d{1,7})(?:\)|$)/.exec(line.slice(at + marker.length));
    if (m) frames.push({ module: 'supervisor', line: Number(m[1]), column: Number(m[2]) });
    if (frames.length === 4) break;
  }
  return {
    name: names.has(error?.name) ? error.name : 'Error',
    code: codes.has(error?.code) ? error.code : null,
    syscall: syscalls.has(error?.syscall) ? error.syscall : null,
    frames,
  };
}

async function folderFor(root) {
  const canonical = await realpath(resolve(root));
  await readTaskSnapshot(canonical);
  await privateDirectory(join(canonical, '.chalko'));
  const folder = join(canonical, '.chalko/supervisor');
  await privateDirectory(folder);
  return { root: canonical, folder };
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function atomic(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  await replaceFile(path + '.tmp', path);
}

function interruptedDiagnosis(data, ownership = null) {
  const containment = data.launcherContainment ?? null;
  const hostJobClose = containment?.killOnJobClose === true;
  const pidReused = ownership?.status === 'pid_reused';
  const exitDiagnosis = {
    kind: hostJobClose ? 'host_job_close_likely' : pidReused ? 'pid_reused' : 'unconfirmed_exit',
    pidAlive: pidReused || (ownership?.status === 'unverified' && ownership?.alive === true),
    pidReused,
    ownershipStatus: ownership?.status ?? null,
    ownershipReason: ownership?.reason ?? null,
    supervisorPid: data.pid ?? null,
    launcherPid: containment?.launcherPid ?? null,
    inJob: containment?.inJob ?? null,
    killOnJobClose: containment?.killOnJobClose ?? null,
    limitFlags: containment?.limitFlags ?? null,
    recordedPhase: data.phase,
    childPid: data.childPid ?? null,
    childLaunchPending: data.childLaunchPending ?? false,
    childExit: data.childExit ?? null,
    childTermination: data.childTermination ?? null,
  };
  const reason = hostJobClose
    ? 'Supervisor process exited before a terminal checkpoint while its launcher/host ran inside a Windows Job Object (KILL_ON_JOB_CLOSE; descendants terminate when the launching runner closes). Keep the launching runner alive (e.g. Wait-Process or --watch) or run from an unconstrained host shell before restarting supervision'
    : pidReused
      ? 'Supervisor process exited before a terminal checkpoint and its PID was reused by another process; restart supervision to continue the saved task'
      : 'Supervisor process exited before a terminal checkpoint; restart supervision to continue the saved task';
  return { exitDiagnosis, reason };
}

function reconciliationMatchesEpisode(data) {
  const rec = data?.terminationReconciliation;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (!isBoundedString(data.nonce) || !isBoundedString(data.taskId)) return null;
  if (rec.kind !== 'operator-inspection' || rec.nonce !== data.nonce || rec.taskId !== data.taskId) return null;
  if (!isBoundedString(rec.inspectedAt, 100) || !Number.isFinite(Date.parse(rec.inspectedAt))) return null;
  if (rec.unverifiedPidAcknowledged !== undefined && typeof rec.unverifiedPidAcknowledged !== 'boolean') return null;
  const validOptionalAckPid = value => value === undefined || value === null || isValidPid(value);
  if (!validOptionalAckPid(rec.acknowledgedSupervisorPid) || !validOptionalAckPid(rec.acknowledgedChildPid))
    return null;
  return rec;
}

/** Inspect current supervisor journal and verify recorded OS process ownership. */
export async function supervisorStatus(root, { inspectProcess } = {}) {
  const canonical = await realpath(resolve(root));
  return evaluateSupervisorStatus(canonical, { inspectProcess, attempt: 0 });
}

async function evaluateSupervisorStatus(canonical, { inspectProcess, knownOwner = null, attempt = 0 } = {}) {
  const statePath = join(canonical, '.chalko/supervisor/state.json');
  const data = await readJson(statePath);
  if (!data) {
    return {
      running: false,
      pidAlive: false,
      ownerVerified: false,
      ownershipStatus: 'not_started',
      ownershipReason: null,
      pidReused: false,
      ownershipAmbiguous: false,
      phase: 'not_started',
    };
  }
  if (data.schema !== 1 || typeof data.root !== 'string' || !isAbsolute(data.root) || typeof data.nonce !== 'string') {
    throw Error('Invalid supervisor state');
  }
  const containmentFile = await readJson(join(canonical, '.chalko/supervisor/containment.json')).catch(() => null);
  const matchedContainment =
    containmentFile && containmentFile.nonce === data.nonce && containmentFile.taskId === data.taskId
      ? containmentFile
      : null;
  const withContainment =
    matchedContainment && !data.launcherContainment?.inspectable
      ? { ...data, launcherContainment: matchedContainment }
      : data;
  const terminal = TERMINAL_PHASES.has(data.phase);
  const rec = reconciliationMatchesEpisode(data);
  const supervisorReconciled = Boolean(
    rec && rec.unverifiedPidAcknowledged === true && rec.acknowledgedSupervisorPid === data.pid,
  );
  const childReconciled = Boolean(
    rec && rec.unverifiedPidAcknowledged === true && rec.acknowledgedChildPid === data.childPid,
  );

  let recordedOwnerIdentity =
    data.processIdentity ??
    (knownOwner && knownOwner.pid === data.pid && knownOwner.nonce === data.nonce ? knownOwner.identity : undefined);
  // Preserve terminal-exit tracking when an active supervisor holds a process-identity-verified
  // owner.json.lock while a terminal state.json fixture omitted processIdentity.
  if (!recordedOwnerIdentity && data.root === canonical && terminal) {
    const lockInfo = await inspectCheckpointLock(join(canonical, '.chalko/supervisor/owner.json'), {
      inspectProcess,
    }).catch(() => null);
    if (lockInfo?.owner?.pid === data.pid && isValidProcessIdentity(lockInfo.owner.processIdentity, data.pid)) {
      recordedOwnerIdentity = lockInfo.owner.processIdentity;
    }
  }
  const ownerOwnership = await verifyProcessOwnership(data.pid, recordedOwnerIdentity, { probe: inspectProcess });

  // An async OS process probe can span a clean supervisor shutdown or replacement.
  // Re-read state.json if a non-terminal supervisor turned out dead/reused/unverified
  // so a clean terminal checkpoint written just before exit is never reported interrupted.
  if (!terminal && ownerOwnership.status !== 'verified_alive' && attempt < 2) {
    const latest = await readJson(statePath).catch(() => null);
    if (
      !latest ||
      latest.nonce !== data.nonce ||
      latest.pid !== data.pid ||
      latest.phase !== data.phase ||
      latest.updatedAt !== data.updatedAt
    ) {
      return evaluateSupervisorStatus(canonical, { inspectProcess, knownOwner, attempt: attempt + 1 });
    }
  }

  if (data.root !== canonical) {
    const gone =
      ownerOwnership.status === 'dead' ||
      ownerOwnership.status === 'pid_reused' ||
      ownerOwnership.status === 'invalid_pid' ||
      (ownerOwnership.status === 'unverified' && !ownerOwnership.alive);
    const pidAlive = !gone;
    const reason = pidAlive
      ? 'A supervisor PID for the previous project folder is still alive. Inspect its owner in that folder before starting or stopping supervision here.'
      : 'Supervisor state belongs to the previous project folder. Restore that folder to resume its checkpoint, or create a fresh task here before starting supervision.';
    return {
      ...withContainment,
      root: canonical,
      recordedRoot: data.root,
      recordedPhase: data.phase,
      phase: pidAlive ? 'blocked' : 'interrupted',
      reason,
      running: pidAlive && !terminal,
      pidAlive,
      ownerVerified: ownerOwnership.status === 'verified_alive',
      ownershipStatus: ownerOwnership.status,
      ownershipReason: ownerOwnership.reason,
      pidReused: ownerOwnership.status === 'pid_reused',
      ownershipAmbiguous: ownerOwnership.status === 'unverified' && ownerOwnership.alive === true,
    };
  }

  const hasOwnerPid = isValidPid(data.pid);
  const invalidOwnerPid = data.pid !== undefined && !hasOwnerPid;
  const invalidOwnerIdentity =
    data.processIdentity !== undefined &&
    data.processIdentity !== null &&
    (!hasOwnerPid || !isValidProcessIdentity(data.processIdentity, data.pid));
  const hasChildPid = isValidPid(data.childPid);
  const invalidChildPid = data.childPid !== undefined && data.childPid !== null && !hasChildPid;
  const childOwnership = hasChildPid
    ? await verifyProcessOwnership(data.childPid, data.childProcessIdentity ?? undefined, { probe: inspectProcess })
    : null;
  const invalidChildIdentity =
    data.childProcessIdentity !== undefined &&
    data.childProcessIdentity !== null &&
    (!hasChildPid || !isValidProcessIdentity(data.childProcessIdentity, data.childPid));
  const supervisorActivelyRunning = !terminal && ownerOwnership.status === 'verified_alive';
  const ownerUnverified = Boolean(
    (ownerOwnership.status === 'unverified' && !supervisorReconciled) || invalidOwnerPid || invalidOwnerIdentity,
  );
  // During the brief child-start handshake while the supervisor itself is verified alive,
  // childProcessIdentity may not be written yet; fail closed once the supervisor stops or on denied/failed probes.
  const childMissingTransiently =
    supervisorActivelyRunning &&
    childOwnership?.status === 'unverified' &&
    childOwnership.reason === 'missing_recorded_identity';
  const childUnverified = Boolean(
    (childOwnership?.status === 'unverified' && !childReconciled && !childMissingTransiently) ||
    invalidChildIdentity ||
    invalidChildPid,
  );
  const verifiedOwnerIdentity =
    ownerOwnership.status === 'verified_alive' && ownerOwnership.observedIdentity
      ? ownerOwnership.observedIdentity
      : null;
  const statusBase = status => {
    if (verifiedOwnerIdentity) {
      Object.defineProperty(status, '_verifiedOwnerIdentity', {
        value: { pid: data.pid, nonce: data.nonce, identity: verifiedOwnerIdentity },
        enumerable: false,
      });
    }
    return status;
  };

  if (ownerUnverified || childUnverified) {
    const ownerReason = invalidOwnerIdentity
      ? 'invalid_recorded_identity'
      : invalidOwnerPid
        ? 'invalid_pid'
        : ownerOwnership.reason;
    const childReason = invalidChildPid
      ? 'invalid_child_pid'
      : invalidChildIdentity
        ? 'invalid_child_identity'
        : (childOwnership?.reason ?? 'invalid_child_identity');
    const ambiguousReason = ownerUnverified
      ? 'Supervisor process ownership is unverified (' +
        ownerReason +
        '); inspect owned processes and descendants before starting, stopping or reconciling.'
      : 'Supervisor child process ownership is unverified (' +
        childReason +
        '); inspect owned processes and descendants before starting, stopping or reconciling.';
    return statusBase({
      ...withContainment,
      recordedPhase: data.phase,
      phase: 'blocked',
      reason: ambiguousReason,
      running: false,
      pidAlive: Boolean(ownerOwnership.alive || childOwnership?.alive),
      ownerVerified: ownerOwnership.status === 'verified_alive',
      ownershipStatus: 'unverified',
      ownershipReason: ownerUnverified ? ownerReason : childReason,
      pidReused: ownerOwnership.status === 'pid_reused',
      ownershipAmbiguous: true,
      ...(childOwnership
        ? { childOwnershipStatus: childOwnership.status, childOwnershipReason: childOwnership.reason }
        : {}),
    });
  }

  if (!terminal) {
    if (ownerOwnership.status === 'verified_alive') {
      return statusBase({
        ...withContainment,
        running: true,
        pidAlive: true,
        ownerVerified: true,
        ownershipStatus: 'verified_alive',
        ownershipReason: null,
        pidReused: false,
        ownershipAmbiguous: false,
        ...(childOwnership
          ? { childOwnershipStatus: childOwnership.status, childOwnershipReason: childOwnership.reason }
          : {}),
      });
    }
    const diag = interruptedDiagnosis(withContainment, ownerOwnership);
    return statusBase({
      ...withContainment,
      recordedPhase: data.phase,
      phase: 'interrupted',
      reason: diag.reason,
      exitDiagnosis: diag.exitDiagnosis,
      running: false,
      pidAlive:
        ownerOwnership.status === 'pid_reused' ||
        (ownerOwnership.status === 'unverified' && ownerOwnership.alive === true),
      ownerVerified: false,
      ownershipStatus: ownerOwnership.status,
      ownershipReason: ownerOwnership.reason,
      pidReused: ownerOwnership.status === 'pid_reused',
      ownershipAmbiguous: false,
      ...(supervisorReconciled ? { ownerReconciled: true } : {}),
      ...(childOwnership
        ? { childOwnershipStatus: childOwnership.status, childOwnershipReason: childOwnership.reason }
        : {}),
    });
  }

  return statusBase({
    ...withContainment,
    running: false,
    pidAlive: ownerOwnership.alive,
    ownerVerified: ownerOwnership.status === 'verified_alive',
    ownershipStatus: ownerOwnership.status,
    ownershipReason: ownerOwnership.reason,
    pidReused: ownerOwnership.status === 'pid_reused',
    ownershipAmbiguous: false,
    ...(supervisorReconciled ? { ownerReconciled: true } : {}),
    ...(childOwnership
      ? { childOwnershipStatus: childOwnership.status, childOwnershipReason: childOwnership.reason }
      : {}),
  });
}

async function closing(root, status, { inspectProcess } = {}) {
  if (!status.pidAlive || status.pidReused) return false;
  if (status.ownershipAmbiguous) return true;
  if (status.running || (status.processLifetimeOwned !== false && !status.ownerReconciled)) return true;
  // An embedded runSupervisor call or explicitly reconciled unverified owner still checks owner.json.lock.
  const lock = await inspectCheckpointLock(join(root, '.chalko/supervisor/owner.json'), { inspectProcess });
  if (lock.status === 'unlocked' || lock.status === 'dead' || lock.status === 'pid_reused') return false;
  if (status.ownerReconciled && lock.status === 'unverified' && lock.owner?.pid === status.pid) return false;
  return true;
}

function containmentAdvisory(containment) {
  if (!containment || typeof containment !== 'object') return {};
  if (containment.killOnJobClose === true) {
    return {
      detachedAfterLauncherExit: false,
      requiresLongLivedLauncher: true,
      containmentWarning:
        'Host process is inside a Windows Job Object (KILL_ON_JOB_CLOSE); closing the launching runner will terminate supervisor and child processes unless kept open (e.g. Wait-Process or --watch).',
    };
  }
  return containment.killOnJobClose === false
    ? { detachedAfterLauncherExit: true, requiresLongLivedLauncher: false }
    : {};
}

/** Start a detached supervisor process for the folder's saved task if none is running. */
export async function startSupervisor(root, { inspectContainment = null, inspectProcess } = {}) {
  const target = await folderFor(root);
  const preLockStatus = await supervisorStatus(target.root, { inspectProcess });
  let knownOwner = preLockStatus._verifiedOwnerIdentity ?? null;
  const releaseStartLock = await ownCheckpoint(join(target.folder, 'start.json'), { inspectProcess });
  try {
    let previous = await evaluateSupervisorStatus(target.root, { inspectProcess, knownOwner });
    knownOwner = previous._verifiedOwnerIdentity ?? knownOwner;
    const probeContainment = async () => {
      if (typeof inspectContainment !== 'function') return null;
      return inspectContainment({ timeoutMs: 8000 }).catch(() => ({
        platform: process.platform,
        inspectable: false,
        inJob: null,
        killOnJobClose: null,
        limitFlags: null,
      }));
    };
    if (previous.ownershipAmbiguous) {
      throw Error(
        previous.reason || 'Supervisor process ownership is unverified; inspect and reconcile before starting',
      );
    }
    if (previous.running) {
      const containment = previous.launcherContainment?.inspectable
        ? previous.launcherContainment
        : await probeContainment();
      const launcherContainment = containment
        ? { launcherPid: process.pid, observedAt: new Date().toISOString(), ...containment }
        : null;
      return {
        ...previous,
        alreadyRunning: true,
        ...(launcherContainment ? { launcherContainment, ...containmentAdvisory(launcherContainment) } : {}),
      };
    }
    const exitDeadline = Date.now() + 5000;
    while ((await closing(target.root, previous, { inspectProcess })) && Date.now() < exitDeadline) {
      await delay(50);
      previous = await evaluateSupervisorStatus(target.root, { inspectProcess, knownOwner });
      knownOwner = previous._verifiedOwnerIdentity ?? knownOwner;
      if (previous.running) {
        const containment = previous.launcherContainment?.inspectable
          ? previous.launcherContainment
          : await probeContainment();
        const launcherContainment = containment
          ? { launcherPid: process.pid, observedAt: new Date().toISOString(), ...containment }
          : null;
        return {
          ...previous,
          alreadyRunning: true,
          ...(launcherContainment ? { launcherContainment, ...containmentAdvisory(launcherContainment) } : {}),
        };
      }
    }
    if (previous.ownershipAmbiguous) {
      throw Error(
        previous.reason || 'Supervisor process ownership is unverified; inspect and reconcile before starting',
      );
    }
    if (await closing(target.root, previous, { inspectProcess })) {
      throw Error('Previous supervisor process is still exiting; task and budgets are unchanged');
    }
    const ownerLock = await inspectCheckpointLock(join(target.folder, 'owner.json'), { inspectProcess });
    if (ownerLock.status === 'verified_alive' || ownerLock.status === 'unverified') {
      throw Error(
        'Previous supervisor lock is still active or unverified (' +
          (ownerLock.reason || ownerLock.status) +
          '); inspect before starting',
      );
    }
    const recovery = await supervisorRecoveryBlock(target.root, { inspectProcess });
    if (recovery) throw Error(recovery.reason);
    const containment = await probeContainment();
    let launchError = null;
    const child = spawn(process.execPath, [entry, target.root], {
      cwd: target.root,
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
    });
    child.on('error', e => {
      launchError = e.code || 'spawn_failed';
    });
    child.unref();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (launchError) throw Error('Supervisor could not start: ' + launchError);
      const status = await supervisorStatus(target.root, { inspectProcess });
      if (!status.recordedRoot && status.nonce !== previous.nonce && (status.pid === child.pid || status.running)) {
        if (status.ownershipAmbiguous) throw Error(status.reason);
        if (status.phase === 'interrupted') throw Error(status.reason);
        if (!containment) return status;
        const launcherContainment = {
          launcherPid: process.pid,
          observedAt: new Date().toISOString(),
          taskId: status.taskId,
          nonce: status.nonce,
          ...containment,
        };
        await atomic(join(target.folder, 'containment.json'), launcherContainment);
        return { ...status, launcherContainment, ...containmentAdvisory(launcherContainment) };
      }
      await delay(50);
    }
    throw Error('Supervisor did not acknowledge startup; inspect local supervisor state');
  } finally {
    await releaseStartLock();
  }
}

/** Request cooperative stop for a verified live supervisor; fail closed when ambiguous. */
export async function stopSupervisor(root, { inspectProcess } = {}) {
  const status = await supervisorStatus(root, { inspectProcess });
  if (status.recordedRoot) return status;
  if (status.ownershipAmbiguous) return { ...status, stopRefused: true };
  if (status.pidReused) return status;
  const target = await folderFor(root);
  if (!(await closing(target.root, status, { inspectProcess }))) return status;
  if (status.running)
    await atomic(join(target.folder, 'stop.json'), { nonce: status.nonce, at: new Date().toISOString() });
  let knownOwner = status._verifiedOwnerIdentity ?? null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const next = await evaluateSupervisorStatus(target.root, { inspectProcess, knownOwner });
    knownOwner = next._verifiedOwnerIdentity ?? knownOwner;
    if (!(await closing(target.root, next, { inspectProcess }))) return next;
    await delay(50);
  }
  return {
    ...(await evaluateSupervisorStatus(target.root, { inspectProcess, knownOwner })),
    stopRequested: status.running,
    processExitPending: true,
  };
}

async function resumeChild(root, stopped, onChild, onExit = () => {}) {
  const child = spawn(process.execPath, [cli, 'resume', root, '--json'], {
    cwd: root,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  let stopping = false,
    closed = false,
    polling = false,
    pending = Promise.resolve(),
    failure,
    termination = null,
    timer,
    exitRecord = Promise.resolve();
  let acceptExit = true,
    onClose;
  // Subscribe before awaiting the durable start handshake: spawn can fail or the
  // CLI can exit while the ownership record is being written.
  const resultPromise = new Promise((done, reject) => {
    child.once('error', reject);
    onClose = (code, signal) => {
      closed = true;
      if (acceptExit && Number.isInteger(child.pid)) {
        exitRecord = Promise.resolve().then(() => onExit({ code, signal }));
        exitRecord.catch(() => {});
      }
      done({ code, signal });
    };
    child.once('close', onClose);
  });
  // An early spawn error is still handled if it precedes the handshake's await.
  resultPromise.catch(() => {});
  // The supervisor cannot observe the CLI's separately contained checks, so a
  // gone CLI group is not sufficient proof that all descendants are gone.
  const terminate = async () => {
    const outcome = await terminateProcessTree(child);
    return outcome.confirmed && outcome.scope === 'process-group'
      ? { ...outcome, confirmed: false, reason: 'nested_process_groups_unverified' }
      : outcome;
  };
  try {
    await onChild(child.pid);
    timer = setInterval(() => {
      if (closed || stopping || polling) return;
      polling = true;
      pending = (async () => {
        try {
          const requested = await stopped();
          if (!closed && requested) {
            stopping = true;
            termination = await terminate();
          }
        } catch (error) {
          failure = error;
          if (!closed) {
            stopping = true;
            termination = await terminate();
          }
        } finally {
          polling = false;
        }
      })();
    }, 100);
    const result = await resultPromise;
    closed = true;
    clearInterval(timer);
    await pending;
    await exitRecord;
    if (failure) throw failure;
    return { ...result, stopped: stopping, ...(termination ? { termination } : {}) };
  } catch (error) {
    // A failed ownership write must not leave a running child behind.
    if (!closed) termination = await terminate();
    if (termination)
      try {
        error.termination ??= termination;
      } catch {}
    throw error;
  } finally {
    clearInterval(timer);
    acceptExit = false;
    child.removeListener('close', onClose);
    // Drain callbacks that already began, and detach ones that could otherwise
    // overwrite the journal after the supervisor has released its ownership lock.
    await pending;
    await exitRecord;
  }
}

export async function runSupervisor(
  root,
  {
    invoke = resumeChild,
    now = () => Date.now(),
    sleep = delay,
    maxRestarts = 3,
    processLifetimeOwned = false,
    inspectContainment = null,
    inspectProcess,
  } = {},
) {
  if (
    typeof processLifetimeOwned !== 'boolean' ||
    !Number.isInteger(maxRestarts) ||
    maxRestarts < 0 ||
    maxRestarts > 10
  ) {
    throw Error('Invalid supervisor restart bound');
  }
  const target = await folderFor(root);
  const release = await ownCheckpoint(join(target.folder, 'owner.json'), { inspectProcess });
  const probed = typeof inspectContainment === 'function' ? await inspectContainment().catch(() => null) : null;
  const launcherContainment = probed
    ? { launcherPid: process.ppid ?? null, observedAt: new Date(now()).toISOString(), ...probed }
    : null;
  let journal,
    failure,
    writes = Promise.resolve(),
    acceptChildCallbacks = true,
    childEpoch = 0;
  // Child-start, stop-control and child-exit receipts can overlap. Serialize fixed
  // snapshots so an older write never restores a PID after its observed exit.
  const persist = () => {
    journal.updatedAt = new Date(now()).toISOString();
    const snapshot = JSON.parse(JSON.stringify(journal));
    const operation = writes.then(() => atomic(join(target.folder, 'state.json'), snapshot));
    writes = operation.catch(() => {});
    return operation;
  };
  // The stop request is journaled as soon as it is observed, before the child is
  // terminated; childPid is cleared only when the child's exit was observed.
  const stopped = async () => {
    const control = await readJson(join(target.folder, 'stop.json'));
    const requested = control?.nonce === journal.nonce;
    if (requested && !journal.stopRequestedAt) {
      journal.stopRequestedAt =
        typeof control.at === 'string' && Number.isFinite(Date.parse(control.at))
          ? control.at
          : new Date(now()).toISOString();
      journal.stopObservedAt = new Date(now()).toISOString();
      await persist();
    }
    return requested;
  };
  const onChild = async pid => {
    if (!acceptChildCallbacks) return Promise.reject(Error('Supervisor invocation closed'));
    const epoch = ++childEpoch;
    const validPid = isValidPid(pid) ? pid : null;
    journal.childPid = validPid;
    delete journal.childProcessIdentity;
    journal.childLaunchPending = false;
    delete journal.childExit;
    delete journal.childTermination;
    delete journal.childExitUnconfirmed;
    await persist();
    if (validPid !== null && childEpoch === epoch && acceptChildCallbacks && journal.childPid === validPid) {
      const inspected = await inspectProcessIdentity(validPid, { probe: inspectProcess }).catch(() => null);
      if (
        inspected?.state === 'identified' &&
        isValidProcessIdentity(inspected.identity, validPid) &&
        childEpoch === epoch &&
        acceptChildCallbacks &&
        journal.childPid === validPid
      ) {
        journal.childProcessIdentity = inspected.identity;
        await persist();
      }
    }
  };
  const onExit = ({ code = null, signal = null } = {}) => {
    if (!acceptChildCallbacks) return Promise.resolve();
    childEpoch++;
    journal.childExit = { pid: journal.childPid, code, signal, observedAt: new Date(now()).toISOString() };
    journal.childPid = null;
    delete journal.childProcessIdentity;
    journal.childLaunchPending = false;
    return persist();
  };
  const wait = async deadline => {
    while (now() < deadline) {
      if (await stopped()) return false;
      const checkpoint = await readTaskSnapshot(target.root);
      // A direct CLI pause or task replacement must wake an idle quota/backoff wait.
      if (
        checkpoint.id !== journal.taskId ||
        checkpoint.status === 'paused' ||
        checkpoint.pendingMutation ||
        checkpoint.active?.kind === 'repair'
      )
        return true;
      await sleep(Math.min(250, deadline - now()));
    }
    return !(await stopped());
  };
  async function pauseTask() {
    const unlock = await ownCheckpoint(join(target.root, '.chalko/task.json'), { inspectProcess });
    try {
      const state = await loadTask(target.root);
      if (state.id !== journal.taskId) return;
      state.resumeAfterQuota ||= state.status === 'waiting_limit';
      state.status = state.pendingMutation ? 'blocked' : 'paused';
      state.stopReason = state.pendingMutation
        ? 'Supervisor stopped during uncertain repair; inspect before --reconcile'
        : 'User stopped supervisor';
      await saveTask(state);
    } finally {
      await unlock();
    }
  }
  try {
    const initial = await readTaskSnapshot(target.root);
    const recovery = await supervisorRecoveryBlock(target.root, {
      taskId: initial.id,
      processId: 0,
      parentProcessId: 0,
      inspectProcess,
    });
    if (recovery) throw Error(recovery.reason);
    const nonce = randomUUID();
    const previous = await readJson(join(target.folder, 'state.json'));
    if (previous && previous.root !== target.root)
      throw Error('Previous supervisor journal belongs to another project folder; inspect it before recovery');
    // A pending intent covers the crash window between OS spawn and durable PID.
    // Live/unverified PIDs block conservatively; reused PIDs still require operator reconciliation.
    const reconciliation = reconciliationMatchesEpisode(previous);
    const reconciled = Boolean(reconciliation);
    let childOwnership = null;
    if (isValidPid(previous?.childPid)) {
      childOwnership = await verifyProcessOwnership(previous.childPid, previous.childProcessIdentity ?? undefined, {
        probe: inspectProcess,
      });
      if (childOwnership.status === 'verified_alive') {
        throw Error(
          'Previous supervisor child exit is unresolved and its recorded PID is alive; inspect it before restarting supervision',
        );
      }
      if (childOwnership.status === 'unverified') {
        const childAck =
          reconciled &&
          reconciliation.unverifiedPidAcknowledged === true &&
          reconciliation.acknowledgedChildPid === previous.childPid;
        if (!childAck) {
          throw Error(
            'Previous supervisor child exit is unresolved and its process ownership is unverified (' +
              childOwnership.reason +
              '); inspect it before restarting supervision',
          );
        }
      }
    }
    if (!reconciled && previous?.childLaunchPending === true)
      throw Error(
        'Previous child launch is unresolved; inspect the saved launch intent, then use supervisor reconcile before restarting',
      );
    if (!reconciled && isValidPid(previous?.childPid))
      throw Error(
        'Previous supervisor child exit is unresolved; a missing PID is not process-tree proof. Inspect, then use supervisor reconcile',
      );
    if (!reconciled && previous?.childTermination && previous.childTermination.confirmed !== true)
      throw Error(
        'Previous process tree termination is unconfirmed; inspect it, then use supervisor reconcile before restarting',
      );
    const previousChild =
      previous && (previous.childPid || previous.childExit || previous.childTermination)
        ? {
            pid: previous.childPid ?? previous.childExit?.pid ?? previous.childTermination?.pid ?? null,
            exit: previous.childExit ?? null,
            termination: previous.childTermination ?? null,
            reconciliation: previous.terminationReconciliation ?? null,
            ...(previous.childPid
              ? { exitUnconfirmed: true, pidObservedAlive: childOwnership?.status === 'verified_alive' }
              : {}),
          }
        : previous?.previousChild;
    const processIdentity = await currentProcessIdentity({ probe: inspectProcess }).catch(() => null);
    journal = {
      schema: 1,
      root: target.root,
      taskId: initial.id,
      pid: process.pid,
      ...(processIdentity ? { processIdentity } : {}),
      processLifetimeOwned,
      launcherContainment,
      nonce,
      phase: 'starting',
      startedAt: new Date(now()).toISOString(),
      restarts: 0,
      childPid: null,
      childLaunchPending: false,
      reason: null,
      ...(previousChild ? { previousChild } : {}),
    };
    await persist();
    for (;;) {
      if (await stopped()) {
        await pauseTask();
        journal.phase = 'stopped';
        journal.reason = 'User requested stop';
        break;
      }
      const state = await readTaskSnapshot(target.root);
      if (state.id !== journal.taskId) {
        journal.phase = 'blocked';
        journal.reason = 'Task replaced; start supervision explicitly for the new task';
        break;
      }
      if (state.pendingMutation || state.active?.kind === 'repair') {
        journal.phase = 'needs_review';
        journal.reason = 'Uncertain mutation needs explicit reconciliation';
        break;
      }
      if (state.status === 'paused') {
        journal.phase = 'stopped';
        journal.reason = 'Task is paused';
        break;
      }
      const quotaPending = state.status === 'waiting_limit' || state.resumeAfterQuota === true;
      const reset = Date.parse(state.retryAt);
      if (quotaPending && !Number.isFinite(reset)) {
        journal.phase = 'blocked';
        journal.reason =
          'Saved quota wait has no valid reset deadline; inspect provider metadata before automatic resume';
        break;
      }
      if (quotaPending && reset > now()) {
        journal.phase = 'waiting_limit';
        journal.nextWakeAt = state.retryAt;
        await persist();
        await wait(reset);
        continue;
      }
      if (['verified', 'needs_review', 'blocked'].includes(state.status)) {
        const report = await statusReport(state);
        if (report.gate.status === 'Verified') {
          journal.phase = 'complete';
          break;
        }
        if (state.status !== 'verified') {
          journal.phase = state.status;
          journal.reason = state.stopReason || 'Task requires review';
          break;
        }
      }
      journal.phase = 'running';
      delete journal.nextWakeAt;
      journal.childLaunchPending = true;
      await persist();
      const result = await invoke(target.root, stopped, onChild, onExit);
      if (result?.termination) journal.childTermination = result.termination;
      if (journal.childPid !== null) {
        journal.phase = 'blocked';
        journal.reason = 'CLI exit was not observed; inspect the previous child before another dispatch';
        break;
      }
      journal.childLaunchPending = false;
      // A controller can crash after launching checks in separate groups. Its own
      // observed exit does not prove those descendants gone. Record that uncertainty
      // before any branch returns, and never restart it without confirmed cleanup.
      const abnormalExit = ![0, 2, 3].includes(result.code) || Boolean(result.signal);
      const unsafeAbnormalExit = abnormalExit && result.termination?.confirmed !== true;
      if (unsafeAbnormalExit && !result.termination)
        journal.childTermination = {
          pid: journal.childExit?.pid ?? null,
          confirmed: false,
          scope: 'process-tree',
          reason: 'abnormal_controller_exit_descendants_unverified',
        };
      if (result.stopped || (await stopped())) {
        await pauseTask();
        journal.phase = 'stopped';
        journal.reason = 'User requested stop';
        break;
      }
      if (unsafeAbnormalExit) {
        journal.phase = 'blocked';
        journal.reason =
          'Controller exited abnormally without confirmed process-tree cleanup; inspect its descendants, then use supervisor reconcile';
        break;
      }
      const after = await readTaskSnapshot(target.root);
      if (after.pendingMutation || after.active?.kind === 'repair') {
        journal.phase = 'needs_review';
        journal.reason = 'Interrupted mutation needs reconciliation';
        break;
      }
      if (after.status === 'waiting_limit') continue;
      if (after.execution || after.active || after.status === 'running') {
        if (journal.restarts >= maxRestarts) {
          journal.phase = 'blocked';
          journal.reason = 'Read-only crash restart budget reached';
          break;
        }
        journal.restarts++;
        journal.phase = 'recovering';
        await persist();
        await wait(now() + Math.min(30000, 1000 * 2 ** (journal.restarts - 1)));
        continue;
      }
      if (![0, 2, 3].includes(result.code)) {
        journal.phase = 'blocked';
        journal.reason = 'CLI stopped without a recoverable checkpoint';
        break;
      }
    }
  } catch (error) {
    failure = error;
    if (journal) {
      journal.phase = 'failed';
      journal.failure = diagnosticFailure(error);
      journal.reason = journal.failure.code || 'Supervisor execution failed';
      if (error?.termination) journal.childTermination = error.termination;
    }
    throw error;
  } finally {
    acceptChildCallbacks = false;
    // A child whose exit was never observed keeps its PID; it is not reported stopped.
    try {
      if (journal) {
        if (journal.childPid !== null) journal.childExitUnconfirmed = true;
        await persist();
      }
    } catch (error) {
      if (!failure) throw error;
    } finally {
      await release();
    }
  }
  return { ...journal, running: false };
}

async function validateReconcilableJournal(
  journal,
  expectedRoot,
  { confirmUnverifiedPid = false, inspectProcess } = {},
) {
  if (
    !journal ||
    typeof journal !== 'object' ||
    Array.isArray(journal) ||
    journal.schema !== 1 ||
    journal.root !== expectedRoot ||
    !isBoundedString(journal.nonce) ||
    !isBoundedString(journal.taskId) ||
    !ALL_PHASES.has(journal.phase)
  ) {
    throw Error('Invalid supervisor journal; inspect it before reconciliation');
  }
  const terminal = TERMINAL_PHASES.has(journal.phase);
  const embeddedFinished = terminal && journal.processLifetimeOwned === false;
  if (
    (journal.pid !== undefined && !isValidPid(journal.pid)) ||
    (journal.processIdentity !== undefined &&
      journal.processIdentity !== null &&
      (!isValidPid(journal.pid) || !isValidProcessIdentity(journal.processIdentity, journal.pid)))
  ) {
    throw Error('Invalid supervisor journal owner identity; inspect it before reconciliation');
  }
  if (
    (journal.childPid !== undefined && journal.childPid !== null && !isValidPid(journal.childPid)) ||
    (journal.childProcessIdentity !== undefined &&
      journal.childProcessIdentity !== null &&
      (!isValidPid(journal.childPid) || !isValidProcessIdentity(journal.childProcessIdentity, journal.childPid)))
  ) {
    throw Error('Invalid supervisor journal child identity; inspect it before reconciliation');
  }
  const ownerOwnership = await verifyProcessOwnership(journal.pid, journal.processIdentity ?? undefined, {
    probe: inspectProcess,
  });
  if (ownerOwnership.status === 'verified_alive' && !embeddedFinished) {
    throw Error('The previous supervisor is still alive; stop it before reconciling');
  }
  if (ownerOwnership.status === 'unverified' && !confirmUnverifiedPid) {
    throw Error(
      'The previous supervisor PID ownership is unverified (' +
        ownerOwnership.reason +
        '); pass --confirm-unverified-pid after inspecting owned processes',
    );
  }
  let childOwnership = null;
  if (isValidPid(journal.childPid)) {
    childOwnership = await verifyProcessOwnership(journal.childPid, journal.childProcessIdentity ?? undefined, {
      probe: inspectProcess,
    });
    if (childOwnership.status === 'verified_alive') {
      throw Error('The previous child recorded PID is alive; inspect its owner before reconciliation');
    }
    if (childOwnership.status === 'unverified' && !confirmUnverifiedPid) {
      throw Error(
        'The previous child recorded PID ownership is unverified (' +
          childOwnership.reason +
          '); pass --confirm-unverified-pid after inspecting owned processes',
      );
    }
  }
  return { ownerOwnership, childOwnership };
}

/** Record an explicit operator inspection; it is not proof of OS termination.
 * The caller must require a trusted interactive terminal. Never signal a saved
 * numeric PID, erase its old receipt, or promote confirmed:false into true. */
export async function reconcileSupervisorTermination(root, { confirmUnverifiedPid = false, inspectProcess } = {}) {
  const allowUnverified = confirmUnverifiedPid === true;
  const target = await folderFor(root);
  const startLock = await inspectCheckpointLock(join(target.folder, 'start.json'), { inspectProcess });
  if (startLock.status === 'verified_alive' || startLock.status === 'unverified') {
    throw Error('A supervisor startup is already in progress; inspect it before reconciling');
  }
  const statePath = join(target.folder, 'state.json');
  const before = await supervisorStatus(target.root, { inspectProcess });
  if (before.phase !== 'not_started') {
    if (
      before.running ||
      (before.ownerVerified && (!TERMINAL_PHASES.has(before.phase) || before.processLifetimeOwned !== false))
    ) {
      throw Error('The previous supervisor is still alive; stop it before reconciling');
    }
    if (before.ownershipAmbiguous && !allowUnverified) {
      throw Error(
        'Supervisor or child process ownership is unverified (' +
          (before.ownershipReason || 'unknown') +
          '); inspect owned processes and descendants, then pass --confirm-unverified-pid',
      );
    }
  }
  const preJournal = await readJson(statePath);
  if (before.phase !== 'not_started') {
    if (!preJournal) throw Error('Supervisor state changed concurrently during reconciliation; inspect it and retry');
    await validateReconcilableJournal(preJournal, target.root, {
      confirmUnverifiedPid: allowUnverified,
      inspectProcess,
    });
  } else if (preJournal) {
    throw Error('Supervisor state changed concurrently during reconciliation; inspect it and retry');
  }

  const ownerLockPath = join(target.folder, 'owner.json');
  const ownerLock = await inspectCheckpointLock(ownerLockPath, { inspectProcess });
  if (ownerLock.status === 'verified_alive') {
    throw Error('The previous supervisor is still alive; stop it before reconciling');
  }
  let reconcileLockOwner;
  if (ownerLock.status === 'unverified') {
    if (!allowUnverified || !ownerLock.owner) {
      throw Error(
        'Supervisor ownership lock is unverified (' +
          (ownerLock.reason || 'unknown') +
          '); pass --confirm-unverified-pid after inspecting owned processes',
      );
    }
    reconcileLockOwner = { expectedPid: ownerLock.owner.pid, expectedNonce: ownerLock.owner.nonce };
  }

  const release = await ownCheckpoint(ownerLockPath, {
    inspectProcess,
    ...(reconcileLockOwner ? { reconcileUnverifiedOwner: reconcileLockOwner } : {}),
  });
  try {
    const journal = await readJson(statePath);
    if (before.phase === 'not_started') {
      if (journal) {
        throw Error('Supervisor state changed concurrently during reconciliation; inspect it and retry');
      }
      return { phase: 'not_started', reconciled: false };
    }
    if (!journal) {
      throw Error('Supervisor state changed concurrently during reconciliation; inspect it and retry');
    }
    const beforeRecAt = before.terminationReconciliation?.inspectedAt ?? null;
    if (
      journal.nonce !== before.nonce ||
      journal.updatedAt !== before.updatedAt ||
      (journal.terminationReconciliation?.inspectedAt ?? null) !== beforeRecAt
    ) {
      throw Error('Supervisor state changed concurrently during reconciliation; inspect it and retry');
    }
    const { ownerOwnership, childOwnership } = await validateReconcilableJournal(journal, target.root, {
      confirmUnverifiedPid: allowUnverified,
      inspectProcess,
    });

    const priorMs = Math.max(
      Number.isFinite(Date.parse(journal.updatedAt)) ? Date.parse(journal.updatedAt) : 0,
      Number.isFinite(Date.parse(journal.terminationReconciliation?.inspectedAt))
        ? Date.parse(journal.terminationReconciliation.inspectedAt)
        : 0,
    );
    const inspectedAt = new Date(Math.max(Date.now(), priorMs + 1)).toISOString();
    const ownerUnverified = ownerOwnership.status === 'unverified';
    const childUnverified = childOwnership?.status === 'unverified';
    const acknowledgedUnverified = ownerUnverified || childUnverified;
    journal.terminationReconciliation = {
      kind: 'operator-inspection',
      nonce: journal.nonce,
      taskId: journal.taskId,
      inspectedAt,
      ...(acknowledgedUnverified
        ? {
            unverifiedPidAcknowledged: true,
            ...(ownerUnverified ? { acknowledgedSupervisorPid: journal.pid ?? null } : {}),
            ...(childUnverified ? { acknowledgedChildPid: journal.childPid ?? null } : {}),
          }
        : {}),
    };
    journal.updatedAt = inspectedAt;
    await atomic(statePath, journal);
    return { ...journal, reconciled: true };
  } finally {
    await release();
  }
}
