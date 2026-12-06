import { stopApiRequests } from './api-agent.mjs';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { windowsJobLauncher } from './windows-job.mjs';
import { resolveHostProgram } from './host-program.mjs';
import { existsSync, constants as fsConstants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter, isAbsolute } from 'node:path';
const activeProcesses = new Set();
const stopping = new WeakMap();
const containedProcesses = new WeakSet();
const posixGuardians = new WeakSet();
const posixGuardian = fileURLToPath(new URL('./posix-guardian.mjs', import.meta.url));
const RECEIPT = '--receipt=';
// Each guarded launch gets a fresh, unguessable receipt path; the guardian creates it exclusively.
const guardedCommand = (argv, deadline) => [
  process.execPath,
  posixGuardian,
  String(process.pid),
  String(Math.floor(deadline)),
  RECEIPT + join(tmpdir(), 'chalko-guardian-' + randomBytes(16).toString('hex') + '.pgid'),
  ...argv,
];
// child -> receipt path, then -> Promise<target process-group id | null> once read.
const guardianReceipts = new WeakMap(),
  guardianTargets = new WeakMap();
/** The guardian's target process-group id, read once from its receipt (then removed), or null. */
function guardianTarget(child) {
  if (guardianTargets.has(child)) return guardianTargets.get(child);
  const file = guardianReceipts.get(child);
  const work = file
    ? (async () => {
        let text = null,
          handle = null;
        try {
          // Trust only a regular file that this user owns, opened without following a link: a file planted
          // by another local user under the same name must not stand in for the guardian's receipt.
          handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
          const info = await handle.stat();
          if (info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && info.size <= 32)
            text = await handle.readFile('utf8');
        } catch {
        } finally {
          await handle?.close().catch(() => {});
        }
        try {
          await unlink(file);
        } catch {}
        const pgid = Number(text);
        return Number.isSafeInteger(pgid) && pgid > 1 && String(pgid) === String(text).trim() ? pgid : null;
      })()
    : Promise.resolve(null);
  guardianTargets.set(child, work);
  return work;
}
const interruption = new AsyncLocalStorage();
export async function withProcessSignal(signal, operation, { onStopRequested, onStop } = {}) {
  if (!signal) return operation();
  const scope = { signal, children: new Set(), lateStops: new Map() };
  let cleanup, stopRequestedAt, requestError;
  const stop = () => {
    if (cleanup) return cleanup;
    stopRequestedAt = new Date().toISOString();
    const children = new Set(scope.children);
    return (cleanup = (async () => {
      // Persist the request before draining when requested. A failed persistence
      // must never prevent cleanup; report that error after the drain completes.
      try {
        await onStopRequested?.({ stopRequestedAt });
      } catch (error) {
        requestError = error;
      }
      const outcomes = await stopProcesses(children, { graceful: true });
      return new Map([...children].map((child, i) => [child, outcomes[i]]));
    })());
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await interruption.run(scope, operation);
  } finally {
    signal.removeEventListener('abort', stop);
    // Reusable scopes do not latch process-wide shutdown. Include children that
    // registered after abort, even if they exited before the operation settled.
    if (cleanup) {
      const outcomes = await cleanup;
      for (;;) {
        const pending = [...scope.lateStops].filter(([child]) => !outcomes.has(child));
        if (!pending.length) break;
        for (const [child, work] of pending) outcomes.set(child, await work);
      }
      await onStop?.({ stopRequestedAt, processes: [...outcomes.values()] });
      if (requestError) throw requestError;
    }
  }
}
export const processSignal = () => interruption.getStore()?.signal;
const checkInterruption = () => processSignal()?.throwIfAborted();

/** Track direct children so CLI shutdown can terminate active process trees. */
export function registerProcess(child, { contained = false } = {}) {
  if (contained) containedProcesses.add(child);
  observeExit(child);
  rememberGroupLeader(child);
  const scope = interruption.getStore();
  activeProcesses.add(child);
  scope?.children.add(child);
  const unregister = () => {
    activeProcesses.delete(child);
    scope?.children.delete(child);
  };
  child.once('close', unregister);
  // A child that starts after the final stop was recorded is stopped at once and
  // reported as a late start, so it cannot run outside the recorded outcome.
  if (finalShutdown) finalShutdown.push(terminateProcessTree(child).then(outcome => ({ ...outcome, lateStart: true })));
  else if (processSignal()?.aborted)
    scope.lateStops.set(
      child,
      terminateProcessTree(child).then(outcome => ({ ...outcome, lateStart: true })),
    );
  return unregister;
}
// Set by the CLI's final stop; this process launches nothing new afterwards.
let finalShutdown = null;
const SHUTDOWN = 'Process shutdown in progress';
const checkShutdown = () => {
  if (finalShutdown) throw Error(SHUTDOWN);
};
/** Terminations of children registered after the final stop began. */
export function lateProcessTerminations() {
  return Promise.all(finalShutdown ?? []);
}

export function registerManagedProcess(child, launch) {
  if (process.platform !== 'win32' && launch[0] === process.execPath && launch[1] === posixGuardian) {
    posixGuardians.add(child);
    if (typeof launch[4] === 'string' && launch[4].startsWith(RECEIPT)) {
      guardianReceipts.set(child, launch[4].slice(RECEIPT.length));
      // Read (and remove) the receipt once the guardian is gone, whether or not it was stopped.
      child.once?.('close', () => void guardianTarget(child));
    }
  }
  return registerProcess(child, { contained: process.platform === 'win32' });
}

export function processLaunchTimedOut(child, code, deadline) {
  return (
    code === 124 && (process.platform === 'win32' || (posixGuardians.has(child) && Date.now() >= Math.floor(deadline)))
  );
}

// A stop request and an observed exit are separate facts. Exit is observed through
// the retained child handle ('exit'/'close' or a recorded exit status), never by
// probing a numeric PID that the OS may already have reused.
const exitObserved = new WeakSet(),
  exitWatched = new WeakSet();
const TERMINATION_CONFIRM_MS = 2000;
function observeExit(child) {
  if (typeof child?.once !== 'function' || exitWatched.has(child)) return;
  exitWatched.add(child);
  const seen = () => exitObserved.add(child);
  child.once('exit', seen);
  child.once('close', seen);
}
const hasExited = child =>
  exitObserved.has(child) ||
  Number.isInteger(child?.exitCode) ||
  (typeof child?.signalCode === 'string' && child.signalCode.length > 0);
function waitForExit(child, deadline) {
  if (hasExited(child)) return Promise.resolve(true);
  if (typeof child?.once !== 'function') return Promise.resolve(false);
  return new Promise(done => {
    let timer;
    const settle = value => {
      clearTimeout(timer);
      child.removeListener?.('exit', seen);
      child.removeListener?.('close', seen);
      done(value);
    };
    const seen = () => settle(true);
    child.once('exit', seen);
    child.once('close', seen);
    timer = setTimeout(() => settle(hasExited(child)), Math.max(0, deadline - Date.now()));
  });
}
// POSIX: kill(-pgid,0) succeeds while any member, zombies included, remains in the group.
async function processGroupGone(pid, deadline) {
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise(done => setTimeout(done, 25));
  }
}
// POSIX: a detached child leads a process group whose id is its PID. Probe only
// while the child is known alive, so a reused PID is never taken for our group.
const groupLeaders = new WeakMap();
function rememberGroupLeader(child) {
  if (process.platform === 'win32' || groupLeaders.has(child) || childPid(child) === null || hasExited(child))
    return groupLeaders.get(child) === true;
  let leader = false;
  try {
    process.kill(-child.pid, 0);
    leader = true;
  } catch {}
  groupLeaders.set(child, leader);
  return leader;
}
/** Terminate an owned child tree and report whether it is verifiably gone.
 * Resolves to {pid,confirmed,scope[,reason]} within a bounded wait (about 2 s):
 * - scope 'job' (Windows contained): the launcher exited, which closed the only
 *   handle of its kill-on-close Job Object; the kernel terminates every member,
 *   including orphaned descendants and nested jobs.
 * - scope 'guardian' (POSIX contained): the guardian exited and the target group
 *   named in its receipt has no member left. The guardian's exit alone cannot
 *   prove that (SIGKILL or a crash can bypass its handlers), so without a
 *   readable receipt the termination stays unconfirmed, even for clean exits.
 * - scope 'process-group' (POSIX, group leader): the direct child exited and no
 *   process group with its PID remains.
 * Confirmation never covers descendants that left the boundary on purpose: on
 * POSIX a process that starts its own session or group (setsid, detached spawn).
 * - scope 'process-tree' (Windows uncontained) and 'process' (POSIX, not a group
 *   leader) are never confirmed: taskkill /T cannot reach a descendant whose
 *   parent already exited, and a non-leader shares this process's group
 *   (reason 'descendants_unverified').
 * - scope 'none': the handle never received a PID, so only its exit is checked.
 * confirmed:false is reported, never inferred, when that evidence is missing.
 * An already exited child is never signalled, because its PID may be reused. */
function terminateProcess(child, { graceful = false } = {}) {
  if (!child) return Promise.resolve({ pid: null, confirmed: true, scope: 'none' });
  if (stopping.has(child)) return stopping.get(child);
  observeExit(child);
  const scope = terminationScope(child);
  let resolveWork;
  const work = new Promise(resolve => {
    resolveWork = resolve;
  });
  // Record the pending termination before signalling so an exit inside the
  // graceful window (or synchronously inside kill) still reports an outcome.
  stopping.set(child, work);
  const request =
    graceful && process.platform !== 'win32'
      ? (async () => {
          if (Number.isInteger(child.pid) && !hasExited(child)) {
            // The built-in UI check handles SIGTERM by closing its separately grouped dev server.
            try {
              process.kill(-child.pid, 'SIGTERM');
            } catch {}
            await waitForExit(child, Date.now() + 250);
          }
          if (!hasExited(child)) await requestTermination(child, scope);
        })()
      : requestTermination(child, scope);
  confirmTermination(child, scope, request).then(resolveWork);
  return work;
}
export function terminateProcessTree(child) {
  return terminateProcess(child);
}
// A handle without a PID never created an OS process, so it has no tree to verify.
function terminationScope(child) {
  if (childPid(child) === null) return 'none';
  if (process.platform === 'win32') return containedProcesses.has(child) ? 'job' : 'process-tree';
  if (posixGuardians.has(child)) return 'guardian';
  return rememberGroupLeader(child) ? 'process-group' : 'process';
}
const childPid = child => (Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null);
/** Request: the bounded kill strategy. */
function requestTermination(child, scope) {
  const pid = childPid(child);
  return new Promise(resolve => {
    let done = false,
      killer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const fallback = () => {
      if (!hasExited(child))
        try {
          child.kill('SIGKILL');
        } catch {}
      finish();
    };
    const timer = setTimeout(() => {
      try {
        killer?.kill();
      } catch {}
      fallback();
    }, 900);
    if (hasExited(child)) {
      finish();
      return;
    }
    // The retained Windows child handle identifies the launcher even after PID
    // reuse. Closing that launcher closes its non-inherited Job Object handle.
    if (scope === 'job' || scope === 'none' || scope === 'process') {
      fallback();
      return;
    }
    // The guardian must stay alive to terminate the separately grouped target.
    if (scope === 'guardian') {
      try {
        child.kill('SIGINT');
      } catch {}
      finish();
      return;
    }
    if (scope === 'process-tree') {
      try {
        const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        killer = spawn(executable, ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
        });
        killer.once('error', fallback);
        killer.once('close', code => {
          if (code !== 0) fallback();
          else finish();
        });
      } catch {
        fallback();
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
        finish();
      } catch {
        fallback();
      }
    }
  });
}
/** Verification only: never signals, so it is safe for children that already closed. */
async function confirmTermination(child, scope = terminationScope(child), request = Promise.resolve()) {
  observeExit(child);
  const deadline = Date.now() + TERMINATION_CONFIRM_MS,
    pid = childPid(child),
    outcome = { pid, confirmed: false, scope };
  await request;
  if (!(await waitForExit(child, deadline))) return { ...outcome, reason: 'exit_not_observed' };
  if (scope === 'process-tree' || scope === 'process') return { ...outcome, reason: 'descendants_unverified' };
  if (scope === 'guardian') {
    // The guardian exited; its receipt names the separately grouped target. The group id is
    // probed only after the guardian is gone, and any remaining member keeps it unconfirmed.
    const pgid = await guardianTarget(child);
    if (!pgid) return { ...outcome, reason: 'guardian_cleanup_unverified' };
    if (!(await processGroupGone(pgid, deadline))) return { ...outcome, reason: 'process_group_present' };
    return { ...outcome, confirmed: true };
  }
  if (scope === 'process-group' && !(await processGroupGone(pid, deadline)))
    return { ...outcome, reason: 'process_group_present' };
  return { ...outcome, confirmed: true };
}
/** Settled termination outcome for a child whose stop was requested, else null. */
export function terminationOutcome(child) {
  return child && stopping.has(child) ? stopping.get(child) : null;
}
async function stopProcesses(processes, { graceful = false } = {}) {
  const children = [...processes];
  // Every snapshotted child gets a bounded termination record before any signal
  // is sent, even if it closes during the graceful phase; exited PIDs are never
  // signalled again.
  return Promise.all(children.map(child => terminateProcess(child, { graceful })));
}
/** Stop every registered process tree; resolves to one {pid,confirmed,scope} per process.
 * final:true (CLI exit) also refuses every later launch in this process and stops
 * any child registered afterwards (see lateProcessTerminations). */
export async function stopAllProcesses({ final = false, onStopRequested, graceful = false } = {}) {
  if (final) finalShutdown ??= [];
  const children = new Set(activeProcesses);
  let failure;
  try {
    await onStopRequested?.();
  } catch (error) {
    failure = error;
  }
  stopApiRequests();
  const outcomes = await stopProcesses(children, { graceful });
  if (failure) throw failure;
  return outcomes;
}

const VALIDATION_ENV = new Set([
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_COLLATE',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_MONETARY',
  'TZ',
  'TERM',
  'NO_COLOR',
  'CI',
  'NODE_ENV',
  'PLAYWRIGHT_BROWSERS_PATH',
  'CHALKO_PLAYWRIGHT_PATH',
  'CHALKO_BROWSER_CHANNEL',
  'CHALKO_GATE_ACTIVE',
]);
const environmentPath = env =>
  env.PATH ??
  (process.platform === 'win32'
    ? Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1]
    : undefined) ??
  '';
const absolutePathEntries = value =>
  value
    .split(delimiter)
    .map(raw => (process.platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw))
    .filter(isAbsolute);

/** Project code needs host paths and locale, but should not receive provider credentials or Node preload options. */
export function validationEnvironment(source = process.env) {
  const env = { PATH: absolutePathEntries(environmentPath(source)).join(delimiter) };
  for (const [key, value] of Object.entries(source)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (VALIDATION_ENV.has(name)) env[key] = value;
  }
  return env;
}

// npm.cmd is not a native executable on Windows. Invoke npm's JS entry without cmd.exe.
export function executableCommand(argv, { env = process.env } = {}) {
  if (!Array.isArray(argv) || !argv.length || argv.some(v => typeof v !== 'string' || !v || v.includes('\0')))
    throw Error('Command must be a nonempty argv array');
  if (argv[0] === 'node') return [process.execPath, ...argv.slice(1)];
  if (process.platform === 'win32' && argv[0] === 'npm') {
    const dirs = [dirname(process.execPath), ...absolutePathEntries(environmentPath(env))];
    const file = dirs.map(d => join(d, 'node_modules/npm/bin/npm-cli.js')).find(existsSync);
    if (!file) throw Error('npm JavaScript entrypoint not found; use an absolute node + npm-cli.js command');
    return [process.execPath, file, ...argv.slice(1)];
  }
  return argv;
}
const LAUNCH_SETUP_TIMEOUT_MS = 20000;
/** Read the launcher-enforced deadline embedded in a prepared launch argv, if present. */
export function launchDeadline(launch) {
  if (!Array.isArray(launch)) return null;
  const raw =
    process.platform === 'win32'
      ? launch[1]
      : launch[0] === process.execPath && launch[1] === posixGuardian
        ? launch[3]
        : null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
/** Prepare a deadline-bound process tree. Empty non-executable argv entries
 * are valid (for example Claude --tools ""); no shell parses this command.
 * Pass `timeoutMs` (instead of a pre-computed `deadline`) to separate bounded
 * launcher preparation from the child's execution budget.
 */
export async function prepareProcessLaunch(
  command,
  { deadline, timeoutMs, setupTimeoutMs = LAUNCH_SETUP_TIMEOUT_MS, cwd = process.cwd(), env = process.env } = {},
) {
  const fixed = deadline !== undefined;
  if (
    !Array.isArray(command) ||
    !command.length ||
    !command[0] ||
    command.some(v => typeof v !== 'string' || v.includes(String.fromCharCode(0)))
  )
    throw Error('Invalid contained process launch');
  if (
    fixed
      ? !Number.isFinite(deadline)
      : !Number.isFinite(timeoutMs) || timeoutMs < 1 || !Number.isFinite(setupTimeoutMs) || setupTimeoutMs < 1
  )
    throw Error('Invalid contained process launch');
  const setupDeadline = fixed ? deadline : Date.now() + setupTimeoutMs;
  const expiredMessage = fixed ? 'Process launch deadline exceeded' : 'Process launch setup deadline exceeded';
  checkInterruption();
  checkShutdown();
  if (Date.now() >= setupDeadline) throw Error(expiredMessage);
  const program = await resolveHostProgram(command[0], { cwd, env, searchPath: environmentPath(env) });
  checkInterruption();
  checkShutdown();
  if (Date.now() >= setupDeadline) throw Error(expiredMessage);
  if (process.platform !== 'win32') {
    const effectiveDeadline = fixed ? deadline : Date.now() + timeoutMs;
    return guardedCommand([program, ...command.slice(1)], effectiveDeadline);
  }
  const launcher = await windowsJobLauncher();
  checkInterruption();
  checkShutdown();
  if (Date.now() >= setupDeadline) throw Error(expiredMessage);
  const effectiveDeadline = fixed ? deadline : Date.now() + timeoutMs;
  return [launcher, String(Math.floor(effectiveDeadline)), String(process.pid), program, ...command.slice(1)];
}
export function runValidationCommand(options) {
  return runCommand({ ...options, env: validationEnvironment() });
}
// spawnProcess is an internal test seam (defaults to child_process.spawn); callers do not pass it.
export async function runCommand({
  command,
  cwd,
  timeoutMs = 120000,
  maxOutputBytes = 1048576,
  input,
  env = process.env,
  spawnProcess = spawn,
}) {
  const startedAt = new Date().toISOString();
  let argv;
  try {
    checkInterruption();
    argv = executableCommand(command, { env });
    if (
      input !== undefined &&
      (!(typeof input === 'string' || Buffer.isBuffer(input)) || Buffer.byteLength(input) > 65536)
    )
      throw Error('Command input must be bounded text or a Buffer');
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1)
      throw Error('Command execution needs positive time and output bounds');
    argv = [await resolveHostProgram(argv[0], { cwd, env, searchPath: environmentPath(env) }), ...argv.slice(1)];
  } catch (e) {
    return {
      command,
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: null,
      status: 'blocked',
      output: e.message,
    };
  }
  let launch = argv,
    remaining = timeoutMs;
  if (Date.now() - Date.parse(startedAt) >= timeoutMs)
    return {
      command,
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: null,
      status: 'failed',
      output: '',
      reason: 'Command timeout',
    };
  if (process.platform === 'win32') {
    try {
      const launcher = await windowsJobLauncher();
      remaining = Math.floor(timeoutMs - (Date.now() - Date.parse(startedAt)));
      if (remaining < 1)
        return {
          command,
          startedAt,
          finishedAt: new Date().toISOString(),
          exitCode: null,
          status: 'failed',
          output: '',
          reason: 'Command timeout',
        };
      launch = [launcher, String(Math.floor(Date.parse(startedAt) + timeoutMs)), String(process.pid), ...argv];
    } catch {
      return {
        command,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: null,
        status: 'blocked',
        output: 'Windows validation process containment unavailable',
        reason: 'Process containment unavailable',
      };
    }
  } else launch = guardedCommand(argv, Date.parse(startedAt) + timeoutMs);
  if (processSignal()?.aborted)
    return {
      command,
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: null,
      status: 'blocked',
      output: '',
      reason: 'Command interrupted before launch',
    };
  // Checked synchronously before spawn: nothing starts after the final stop.
  if (finalShutdown)
    return {
      command,
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: null,
      status: 'blocked',
      output: '',
      reason: SHUTDOWN,
    };
  return new Promise(resolve => {
    let output = '',
      size = 0,
      reason = '',
      settled = false,
      forceTimer,
      child;
    // A synchronous launch error (for example spawn UNKNOWN or an invalid option)
    // happens before any child, registration or timer exists: report it fail-closed.
    const launchFailed = why =>
      resolve({
        command,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: null,
        status: 'blocked',
        output: '',
        reason: 'Process launch failed: ' + why,
      });
    try {
      child = spawnProcess(launch[0], launch.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      launchFailed([e?.code, e?.message ?? String(e)].filter(Boolean).join(': '));
      return;
    }
    // EMFILE/ENFILE do not throw: spawn returns a child without the requested pipes
    // and emits 'error' later. Release it before anything is registered or armed.
    const missing = ['stdout', 'stderr', ...(input === undefined ? [] : ['stdin'])].filter(name => !child?.[name]);
    if (missing.length) {
      child?.on?.('error', () => {});
      if (Number.isInteger(child?.pid) && child.pid > 0)
        try {
          child.kill('SIGKILL');
        } catch {}
      launchFailed('missing stdio (' + missing.join(', ') + ')');
      return;
    }
    const unregister = registerManagedProcess(child, launch);
    const finish = (exitCode, error) => {
      if (settled) return;
      if (processLaunchTimedOut(child, exitCode, Date.parse(startedAt) + timeoutMs) && !reason)
        reason = 'Command timeout';
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      unregister();
      const result = {
        command,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode,
        status: exitCode === 0 && !reason && !error ? 'passed' : 'failed',
        output,
        reason: error?.message || reason || null,
      };
      // A stopped command (timeout, output budget or shutdown) settles with its
      // bounded termination outcome rather than while its tree may still run.
      const termination = terminationOutcome(child);
      if (termination) termination.then(outcome => resolve({ ...result, termination: outcome }));
      else resolve(result);
    };
    const stop = why => {
      if (reason || settled) return;
      reason = why;
      // Cleanup and result settlement are independent of inherited stream closure.
      void terminateProcessTree(child);
      forceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, 1100);
    };
    const timer = setTimeout(
      () => stop('Command timeout'),
      Math.max(1, timeoutMs - (Date.now() - Date.parse(startedAt))),
    );
    const collect = data => {
      if (settled || reason) return;
      size += data.length;
      if (size > maxOutputBytes) {
        stop('Output budget exceeded');
        return;
      }
      output += data.toString();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => finish(null, error));
    child.on('close', code => finish(code));
    if (child.stdin) {
      child.stdin.on('error', error => {
        if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') stop('Command input failed');
      });
      child.stdin.end(input);
    }
  });
}
