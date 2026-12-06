import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PROCESS_IDENTITY_SCHEMA = 1;
const MAX_PID = 2147483647;
const MAX_STRING_LEN = 128;
const PROBE_TIMEOUT_MS = 3000;
const PROBE_MAX_BUFFER = 4096;

const selfIdentityCache = new Map();
const selfIdentityPending = new Map();
let cachedBootId;

const isValidPid = pid => Number.isSafeInteger(pid) && pid >= 1 && pid <= MAX_PID;
const isBoundedString = (value, max = MAX_STRING_LEN) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && value.trim().length > 0;

function runExec(file, args, options) {
  return new Promise(resolve => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });
}

function killZero(pid) {
  try {
    process.kill(pid, 0);
    return { alive: true, code: null };
  } catch (error) {
    const code = error?.code ?? null;
    if (code === 'ESRCH') return { alive: false, code };
    return { alive: true, code };
  }
}

function recheckGone(pid, fallbackReason = 'process_changed_during_probe') {
  const check = killZero(pid);
  if (!check.alive) return { exists: false, state: 'dead', reason: 'esrch' };
  if (check.code === 'EPERM')
    return { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' };
  return { exists: true, state: 'unverified', reason: fallbackReason };
}

/** Validate a persisted OS process identity record against optional expected PID. */
export function isValidProcessIdentity(identity, expectedPid) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false;
  if (identity.schema !== PROCESS_IDENTITY_SCHEMA) return false;
  if (!isBoundedString(identity.platform, 64)) return false;
  if (!isValidPid(identity.pid)) return false;
  if (expectedPid !== undefined && identity.pid !== expectedPid) return false;
  if (!isBoundedString(identity.startTime, MAX_STRING_LEN)) return false;
  if (identity.bootId !== undefined && !isBoundedString(identity.bootId, MAX_STRING_LEN)) return false;
  return true;
}

async function probeWin32(pid, killErrorCode) {
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}); try { 'OK|' + $p.get_StartTime().ToFileTimeUtc() } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; if ($e -is [System.InvalidOperationException] -or $e -is [System.ArgumentException]) { 'GONE' } else { 'DENIED|' + $e.GetType().Name } } } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; if ($e -is [System.ComponentModel.Win32Exception]) { 'DENIED|' + $e.GetType().Name } else { 'GONE' } }`;
  const { error, stdout } = await runExec(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    shell: false,
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    encoding: 'utf8',
  });
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (!error) {
    const match = /^OK\|(\d+)$/.exec(text);
    if (match && match[1].length <= MAX_STRING_LEN) {
      return {
        exists: true,
        state: 'identified',
        identity: { schema: PROCESS_IDENTITY_SCHEMA, platform: 'win32', pid, startTime: match[1] },
      };
    }
    if (text === 'DENIED' || text.startsWith('DENIED|')) {
      const check = killZero(pid);
      if (!check.alive) return { exists: false, state: 'dead', reason: 'esrch' };
      return {
        exists: true,
        state: 'inaccessible',
        reason: 'permission_denied',
        code: check.code || killErrorCode || 'EPERM',
      };
    }
    if (text === 'GONE') {
      return recheckGone(pid);
    }
  }
  const check = killZero(pid);
  if (!check.alive) return { exists: false, state: 'dead', reason: 'esrch' };
  return {
    exists: true,
    state: 'unverified',
    reason: check.code === 'EPERM' || killErrorCode === 'EPERM' ? 'permission_denied' : 'probe_failed',
    ...(check.code || killErrorCode ? { code: check.code || killErrorCode } : {}),
  };
}

async function readLinuxBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    const raw = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    cachedBootId = isBoundedString(raw, MAX_STRING_LEN) ? raw : null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

async function probeLinux(pid, killErrorCode) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const endComm = stat.lastIndexOf(')');
    if (endComm < 0) return { exists: true, state: 'unverified', reason: 'probe_failed' };
    const fields = stat
      .slice(endComm + 1)
      .trim()
      .split(/\s+/);
    const startTime = fields[19];
    if (!startTime || !/^\d+$/.test(startTime) || startTime.length > MAX_STRING_LEN) {
      return { exists: true, state: 'unverified', reason: 'probe_failed' };
    }
    const bootId = await readLinuxBootId();
    return {
      exists: true,
      state: 'identified',
      identity: {
        schema: PROCESS_IDENTITY_SCHEMA,
        platform: 'linux',
        pid,
        startTime,
        ...(bootId ? { bootId } : {}),
      },
    };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return recheckGone(pid);
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      return { exists: true, state: 'inaccessible', reason: 'permission_denied', code: error.code };
    }
    return {
      exists: true,
      state: 'unverified',
      reason: killErrorCode === 'EPERM' ? 'permission_denied' : 'probe_failed',
      ...(killErrorCode ? { code: killErrorCode } : {}),
    };
  }
}

async function probePosixPs(pid, killErrorCode) {
  const { error, stdout } = await runExec('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    env: { LC_ALL: 'C', TZ: 'UTC' },
    shell: false,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    encoding: 'utf8',
  });
  const startTime = typeof stdout === 'string' ? stdout.trim() : '';
  if (!error && isBoundedString(startTime, MAX_STRING_LEN)) {
    return {
      exists: true,
      state: 'identified',
      identity: { schema: PROCESS_IDENTITY_SCHEMA, platform: process.platform, pid, startTime },
    };
  }
  const check = killZero(pid);
  if (!check.alive) return { exists: false, state: 'dead', reason: 'esrch' };
  if (check.code === 'EPERM' || killErrorCode === 'EPERM') {
    return { exists: true, state: 'inaccessible', reason: 'permission_denied', code: 'EPERM' };
  }
  return { exists: true, state: 'unverified', reason: 'probe_failed' };
}

async function probeProcessIdentity(pid) {
  if (!isValidPid(pid)) return { exists: false, state: 'invalid_pid', reason: 'invalid_pid' };
  if (pid === process.pid && selfIdentityCache.has(pid)) {
    return { exists: true, state: 'identified', identity: selfIdentityCache.get(pid) };
  }
  const initial = killZero(pid);
  if (!initial.alive) return { exists: false, state: 'dead', reason: 'esrch' };
  let result;
  if (process.platform === 'win32') result = await probeWin32(pid, initial.code);
  else if (process.platform === 'linux') result = await probeLinux(pid, initial.code);
  else result = await probePosixPs(pid, initial.code);
  if (pid === process.pid && result.state === 'identified' && isValidProcessIdentity(result.identity, pid)) {
    selfIdentityCache.set(pid, result.identity);
  }
  return result;
}

/** Inspect OS process identity for a PID, optionally using an injected probe seam. */
export async function inspectProcessIdentity(pid, { probe } = {}) {
  if (!isValidPid(pid)) return { exists: false, state: 'invalid_pid', reason: 'invalid_pid' };
  if (typeof probe !== 'function') return probeProcessIdentity(pid);
  let raw;
  try {
    raw = await probe(pid);
  } catch {
    return { exists: true, state: 'unverified', reason: 'probe_failed' };
  }
  if (!raw || typeof raw !== 'object') return { exists: true, state: 'unverified', reason: 'probe_failed' };
  if (raw.state === 'dead' || raw.exists === false) {
    return { exists: false, state: 'dead', reason: isBoundedString(raw.reason, 64) ? raw.reason : 'esrch' };
  }
  if (raw.state === 'identified') {
    if (isValidProcessIdentity(raw.identity, pid)) {
      return { exists: true, state: 'identified', identity: raw.identity };
    }
    return { exists: true, state: 'unverified', reason: 'probe_failed' };
  }
  if (raw.state === 'inaccessible') {
    return {
      exists: true,
      state: 'inaccessible',
      reason: isBoundedString(raw.reason, 64) ? raw.reason : 'permission_denied',
      ...(raw.code ? { code: raw.code } : {}),
    };
  }
  return {
    exists: true,
    state: 'unverified',
    reason: isBoundedString(raw.reason, 64) ? raw.reason : 'probe_failed',
    ...(raw.code ? { code: raw.code } : {}),
  };
}

/** Acquire and cache the current process identity (uncached when custom probe is injected). */
export async function currentProcessIdentity({ probe } = {}) {
  if (typeof probe === 'function') {
    const result = await inspectProcessIdentity(process.pid, { probe }).catch(() => null);
    return result?.state === 'identified' && isValidProcessIdentity(result.identity, process.pid)
      ? result.identity
      : null;
  }
  if (selfIdentityCache.has(process.pid)) return selfIdentityCache.get(process.pid);
  if (selfIdentityPending.has(process.pid)) return selfIdentityPending.get(process.pid);
  const pending = probeProcessIdentity(process.pid)
    .then(res =>
      res.state === 'identified' && isValidProcessIdentity(res.identity, process.pid) ? res.identity : null,
    )
    .catch(() => null)
    .finally(() => {
      selfIdentityPending.delete(process.pid);
    });
  selfIdentityPending.set(process.pid, pending);
  return pending;
}

/** Verify whether a recorded PID + optional processIdentity still belongs to the same OS process. */
export async function verifyProcessOwnership(pid, recordedIdentity, { probe } = {}) {
  if (!isValidPid(pid)) {
    return {
      status: 'invalid_pid',
      reason: 'invalid_pid',
      alive: false,
      verified: false,
      pidReused: false,
      observedIdentity: null,
    };
  }
  const hasRecorded = recordedIdentity !== undefined && recordedIdentity !== null;
  if (hasRecorded && !isValidProcessIdentity(recordedIdentity, pid)) {
    let alive = true;
    if (typeof probe === 'function') {
      try {
        const inspected = await inspectProcessIdentity(pid, { probe });
        alive = inspected.exists === true;
      } catch {
        alive = true;
      }
    } else {
      alive = killZero(pid).alive;
    }
    return {
      status: 'unverified',
      reason: 'invalid_recorded_identity',
      alive,
      verified: false,
      pidReused: false,
      observedIdentity: null,
    };
  }
  const inspected = await inspectProcessIdentity(pid, { probe });
  if (inspected.state === 'dead' || !inspected.exists) {
    return {
      status: 'dead',
      reason: inspected.reason ?? 'esrch',
      alive: false,
      verified: false,
      pidReused: false,
      observedIdentity: null,
    };
  }
  if (inspected.state === 'inaccessible') {
    return {
      status: 'unverified',
      reason: inspected.reason ?? 'permission_denied',
      alive: true,
      verified: false,
      pidReused: false,
      ...(inspected.code ? { code: inspected.code } : {}),
      observedIdentity: null,
    };
  }
  if (inspected.state !== 'identified') {
    return {
      status: 'unverified',
      reason: inspected.reason ?? 'probe_failed',
      alive: true,
      verified: false,
      pidReused: false,
      ...(inspected.code ? { code: inspected.code } : {}),
      observedIdentity: null,
    };
  }
  const observed = inspected.identity;
  if (!hasRecorded) {
    return {
      status: 'unverified',
      reason: 'missing_recorded_identity',
      alive: true,
      verified: false,
      pidReused: false,
      observedIdentity: observed,
    };
  }
  if (observed.platform !== recordedIdentity.platform) {
    return {
      status: 'unverified',
      reason: 'platform_mismatch',
      alive: true,
      verified: false,
      pidReused: false,
      observedIdentity: observed,
    };
  }
  if (recordedIdentity.bootId && observed.bootId && recordedIdentity.bootId !== observed.bootId) {
    return {
      status: 'pid_reused',
      reason: 'boot_id_mismatch',
      alive: true,
      verified: false,
      pidReused: true,
      observedIdentity: observed,
    };
  }
  if (Boolean(recordedIdentity.bootId) !== Boolean(observed.bootId)) {
    return {
      status: 'unverified',
      reason: 'boot_id_unverified',
      alive: true,
      verified: false,
      pidReused: false,
      observedIdentity: observed,
    };
  }
  if (observed.startTime !== recordedIdentity.startTime) {
    return {
      status: 'pid_reused',
      reason: 'start_time_mismatch',
      alive: true,
      verified: false,
      pidReused: true,
      observedIdentity: observed,
    };
  }
  return {
    status: 'verified_alive',
    reason: null,
    alive: true,
    verified: true,
    pidReused: false,
    observedIdentity: observed,
  };
}
