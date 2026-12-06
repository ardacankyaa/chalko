import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The owner and guardian are direct parent and child. The kernel reparents
// the guardian even when the owner's event loop cannot run a signal handler.
// argv: OWNER_PID DEADLINE_MS [--receipt=FILE] COMMAND [ARGS...]. With a receipt the
// guardian records its target's process-group id there, so the owner can confirm that
// the whole group is gone after the guardian exits.
const RECEIPT = '--receipt=';
export function runGuardian(
  argv = process.argv.slice(2),
  {
    platform = process.platform,
    getPpid = () => process.ppid,
    now = Date.now,
    spawnProcess = spawn,
    kill = (pid, sig) => process.kill(pid, sig),
    stderr = process.stderr,
    signals = process,
    setExitCode = code => {
      process.exitCode = code;
    },
  } = {},
) {
  const [ownerArg, deadlineArg, ...rest] = argv;
  const receipt = rest[0]?.startsWith(RECEIPT) ? rest.shift().slice(RECEIPT.length) : null;
  const [command, ...args] = rest;
  const owner = Number(ownerArg),
    deadline = Number(deadlineArg);
  if (
    platform === 'win32' ||
    !Number.isSafeInteger(owner) ||
    owner < 1 ||
    !Number.isSafeInteger(deadline) ||
    !command ||
    receipt === ''
  ) {
    stderr.write('CHALKO POSIX process containment unavailable.\n');
    setExitCode(125);
    return null;
  }
  if (getPpid() !== owner) {
    stderr.write('CHALKO POSIX process containment unavailable.\n');
    setExitCode(125);
    return null;
  }
  if (now() >= deadline) {
    setExitCode(124);
    return null;
  }
  return supervise({
    owner,
    deadline,
    command,
    args,
    receipt,
    getPpid,
    now,
    spawnProcess,
    kill,
    stderr,
    signals,
    setExitCode,
    writeReceipt,
  });
}

export function supervise({
  owner,
  deadline,
  command,
  args = [],
  receipt = null,
  writeReceipt: recordTarget = writeReceipt,
  getPpid = () => process.ppid,
  now = Date.now,
  spawnProcess = spawn,
  kill = (pid, sig) => process.kill(pid, sig),
  stderr = process.stderr,
  signals = process,
  setExitCode = code => {
    process.exitCode = code;
  },
}) {
  let stopCode = null,
    grace,
    watch,
    child,
    finished = false;
  const signalGroup = signal => {
    const pid = child?.pid;
    if (!Number.isInteger(pid) || pid < 1) return;
    try {
      kill(-pid, signal);
    } catch (error) {
      if (error?.code !== 'ESRCH')
        try {
          child.kill?.(signal);
        } catch {}
    }
  };
  const finish = code => {
    if (finished) return;
    finished = true;
    clearInterval(watch);
    clearTimeout(grace);
    signals.off?.('SIGTERM', graceful);
    signals.off?.('SIGINT', onInterrupt);
    setExitCode(stopCode ?? code);
  };
  const force = code => {
    if (stopCode !== null) return;
    stopCode = code;
    clearTimeout(grace);
    signalGroup('SIGKILL');
  };
  const graceful = () => {
    if (stopCode !== null || grace) return;
    signalGroup('SIGTERM');
    grace = setTimeout(() => force(143), 200);
  };
  const onInterrupt = () => force(130);
  // Handlers are in place before the target starts. A stop that arrived later used the default action and ended the
  // guardian before it recorded its receipt or could signal the target, which then outlived it.
  signals.on?.('SIGTERM', graceful);
  signals.on?.('SIGINT', onInterrupt);
  try {
    child = spawnProcess(command, args, { detached: true, shell: false, stdio: 'inherit' });
  } catch (error) {
    stderr.write('Contained program failed to start: ' + (error?.code ?? error?.message ?? 'unknown') + '\n');
    finish(125);
    return null;
  }
  if (!child || typeof child.once !== 'function') {
    if (Number.isInteger(child?.pid) && child.pid > 0) signalGroup('SIGKILL');
    stderr.write('Contained program failed to start: invalid child handle\n');
    finish(125);
    return null;
  }
  // The target leads its own group (detached), so its pid is the group id. A failed write leaves the
  // owner without proof, which it reports as unconfirmed cleanup rather than guessing.
  if (receipt && Number.isInteger(child.pid) && child.pid > 0) recordTarget(receipt, child.pid);
  // A stop requested while the target was starting reaches it now that its group exists.
  if (stopCode !== null) signalGroup('SIGKILL');
  else if (grace) signalGroup('SIGTERM');
  watch = setInterval(() => {
    if (getPpid() !== owner) force(125);
    else if (now() >= deadline) force(124);
  }, 100);
  const onError = error => {
    if (finished) return;
    signalGroup('SIGKILL');
    stderr.write('Contained program failed to start: ' + (error?.code ?? error?.message ?? 'unknown') + '\n');
    finish(125);
  };
  if (typeof child.on === 'function') child.on('error', onError);
  else child.once('error', onError);
  child.once('exit', (code, signal) => {
    // A command can exit before its process-group descendants close inherited pipes.
    signalGroup('SIGKILL');
    finish(code ?? 128 + (constants.signals[signal] ?? 1));
  });
  return { child, finish };
}

/** Create the receipt exclusively (never follow or replace an existing file) and owner-only. */
export function writeReceipt(file, pgid) {
  try {
    writeFileSync(file, String(pgid), { flag: 'wx', mode: 0o600 });
  } catch {}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runGuardian();
}
