import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The owner and guardian are direct parent and child. The kernel reparents
// the guardian even when the owner's event loop cannot run a signal handler.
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
  const [ownerArg, deadlineArg, command, ...args] = argv;
  const owner = Number(ownerArg),
    deadline = Number(deadlineArg);
  if (
    platform === 'win32' ||
    !Number.isSafeInteger(owner) ||
    owner < 1 ||
    !Number.isSafeInteger(deadline) ||
    !command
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
  return supervise({ owner, deadline, command, args, getPpid, now, spawnProcess, kill, stderr, signals, setExitCode });
}

export function supervise({
  owner,
  deadline,
  command,
  args = [],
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
  signals.on?.('SIGTERM', graceful);
  signals.on?.('SIGINT', onInterrupt);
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runGuardian();
}
