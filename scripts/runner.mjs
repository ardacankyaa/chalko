import './lib/legacy-env.mjs';
import { replaceFile } from './lib/atomic-replace.mjs';
import { readFile, open, mkdir, rm, lstat, stat } from 'node:fs/promises';
import { atomicWrite } from './lib/atomic-write.mjs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve, join, delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  createRun,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  recoverRun,
  pauseRun,
  resumeRun,
  resolveRunMode,
  validateState,
  DEFAULT_MODELS,
} from '../src/engine.mjs';
import { reviewContext, assertReviewScope } from '../src/integration.mjs';
import { demoResult } from '../src/demo.mjs';
import { ownCheckpoint } from './lib/checkpoint-lock.mjs';
import {
  prepareProcessLaunch,
  launchDeadline,
  registerManagedProcess,
  terminateProcessTree,
  terminationOutcome,
  processLaunchTimedOut,
  executableCommand,
} from './chalko/process.mjs';

export async function loadState(path) {
  try {
    return recoverRun(JSON.parse(await readFile(path, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
// Config and checkpoint locations. The defaults moved from harness.config.json and .harness/ to .vyrun/ and then,
// with the rename to CHALKO, to demo.config.json and .chalko/; the old locations are still read so existing checkouts
// keep working.
export const DEFAULT_CONFIG = 'demo.config.json';
export const LEGACY_CONFIG = 'harness.config.json';
// Only a missing path counts as absent; any other error (EACCES, EIO) is rethrown rather than guessed around.
// lookup is lstat where a dangling symlink must still count as an existing entry.
const exists = async (path, lookup = stat) => {
  try {
    await lookup(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
};
// An explicit --config wins. Otherwise use the new default and fall back to the legacy file when only that exists.
export async function resolveConfigPath(requested, cwd = process.cwd()) {
  if (requested) return resolve(cwd, requested);
  const current = resolve(cwd, DEFAULT_CONFIG);
  if (await exists(current)) return current;
  const legacy = resolve(cwd, LEGACY_CONFIG);
  return (await exists(legacy)) ? legacy : current;
}
// Value of a path option, undefined when the flag is absent; a flag without a value is an error, never a silent default.
export function pathOption(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (typeof value !== 'string' || !value || value.startsWith('--')) throw Error(name + ' requires a path');
  return value;
}
// Own the checkpoint at path and, when it does not exist yet, migrate a legacy checkpoint once. legacyPaths is one path
// or a list in preference order (newest former location first); the first legacy checkpoint found is copied. Order
// matters: the destination lock is taken first and absence is re-checked under it; each legacy lock is held while that
// legacy file is read, so a live legacy session blocks migration; the copy is published with an atomic rename, so a
// reader or an interrupted run never sees a partial destination. Legacy files are left untouched. Returns the release
// function.
export async function ownCheckpointMigrating(path, legacyPaths, { write = atomicWrite } = {}) {
  const release = await ownCheckpoint(path);
  try {
    if (await exists(path, lstat)) return release;
    for (const legacyPath of [legacyPaths].flat()) if (await migrateFrom(path, legacyPath, write)) break;
    return release;
  } catch (e) {
    await release();
    throw e;
  }
}
// Copies legacyPath to path under the legacy lock; true when a legacy checkpoint was copied.
async function migrateFrom(path, legacyPath, write) {
  // A legacy session that holds its lock before its first save leaves no file, so the lock is tried before the
  // file lookup. A missing legacy directory means no legacy session can exist; do not create it.
  if (!(await exists(dirname(legacyPath), lstat))) return false;
  let releaseLegacy;
  try {
    releaseLegacy = await ownCheckpoint(legacyPath);
  } catch (e) {
    if (!/^Checkpoint (is already owned|recovery)/.test(e.message)) throw e;
    throw Error('Cannot migrate checkpoint ' + legacyPath + ' to ' + path + ' while it is in use: ' + e.message, {
      cause: e,
    });
  }
  try {
    if (!(await exists(legacyPath, lstat))) return false;
    await write(path, await readFile(legacyPath), { mode: 0o600 }, { removeTempOnError: true });
    return true;
  } finally {
    await releaseLegacy();
  }
}
const stateSaves = new Map();
export async function saveState(path, state) {
  const target = resolve(path),
    key = process.platform === 'win32' ? target.toLowerCase() : target;
  const snapshot = JSON.stringify(state, null, 2);
  if (typeof snapshot !== 'string') throw Error('Invalid checkpoint snapshot');
  const operation = (stateSaves.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      await mkdir(dirname(target), { recursive: true });
      const temporary = target + '.' + randomUUID() + '.tmp';
      let created = false;
      try {
        const file = await open(temporary, 'wx', 0o600);
        created = true;
        try {
          await file.writeFile(snapshot + '\n');
        } finally {
          await file.close();
        }
        await replaceFile(temporary, target);
        created = false;
      } finally {
        if (created) await rm(temporary, { force: true });
      }
    });
  stateSaves.set(key, operation);
  const cleanup = () => {
    if (stateSaves.get(key) === operation) stateSaves.delete(key);
  };
  void operation.then(cleanup, cleanup);
  return operation;
}

const ADAPTER_OUTPUT_LIMIT = 1048576,
  LAUNCHER_STDERR_LIMIT = 256,
  ADAPTER_TIMEOUT = 'Adapter timeout: operation outcome may be unknown';
/** Run one adapter request in an owned, deadline-bound process tree (Windows Job
 * Object launcher or POSIX guardian, see process.mjs). A timeout or output overflow
 * terminates the whole tree and settles only after the bounded termination outcome
 * is known; that outcome is attached to the error as `termination` (confirmed:false
 * when the tree could not be verified gone). spawnProcess is an internal test seam. */
// Windows only: an app execution alias (e.g. Store python) is a reparse point that the
// strict host-program resolver refuses. Name it instead of reporting a missing adapter.
async function appExecutionAlias(program, env) {
  if (process.platform !== 'win32' || /[\\/]/.test(program)) return false;
  const path = env.PATH ?? Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const folder of path
    .split(delimiter)
    .map(v => v.trim().replace(/^"(.*)"$/, '$1'))
    .filter(isAbsolute)) {
    const file = join(folder, /\.exe$/i.test(program) ? program : program + '.exe');
    try {
      await lstat(file);
    } catch {
      continue;
    }
    try {
      await stat(file);
    } catch (e) {
      if (['EACCES', 'EPERM', 'UNKNOWN'].includes(e.code)) return true;
    }
  }
  return false;
}
/** Exit 124 is the owned launcher's deadline code; it means a timeout only once the deadline has passed. */
export function adapterDeadlineExit(child, code, deadline, now = Date.now()) {
  return processLaunchTimedOut(child, code, deadline) && now >= Math.floor(deadline) - 250;
}
/** Exit 125 means a containment launcher failure only when stdout is empty and
 * stderr carries only the launcher's own diagnostic line (never provider logs). */
export function isContainmentLauncherFailure(
  code,
  stdout,
  stderrPrefix,
  stderrOverflow = false,
  platform = process.platform,
) {
  if (code !== 125 || stdout.length > 0 || stderrOverflow) return false;
  const line = String(stderrPrefix || '').trim();
  if (platform === 'win32') return line === 'CHALKO Windows process containment unavailable.';
  return (
    line === 'CHALKO POSIX process containment unavailable.' ||
    /^Contained program failed to start: [A-Za-z0-9_-]+$/.test(line)
  );
}
export function callCommand(
  adapter,
  request,
  {
    timeoutMs = 120000,
    cwd = process.cwd(),
    env = process.env,
    spawnProcess = spawn,
    prepareLaunch = prepareProcessLaunch,
  } = {},
) {
  if (
    !adapter ||
    !Array.isArray(adapter.command) ||
    !adapter.command.length ||
    adapter.command.some(v => typeof v !== 'string' || !v)
  )
    throw Error('Adapter command must be an argv array');
  const budget = Number(timeoutMs);
  if (!Number.isFinite(budget) || budget < 1) throw Error('Adapter timeout must be a positive number of milliseconds');
  const payload = JSON.stringify(request),
    root = resolve(cwd);
  return (async () => {
    let launch;
    try {
      launch = await prepareLaunch(executableCommand(adapter.command, { env }), { timeoutMs: budget, cwd: root, env });
    } catch (e) {
      // Only a program-resolution failure can be an alias; a missing launcher compiler is also ENOENT.
      if (
        e?.code === 'ENOENT' &&
        /^Host executable unavailable/.test(e?.message ?? '') &&
        (await appExecutionAlias(adapter.command[0], env))
      )
        throw Error(
          'Adapter could not start: ' +
            adapter.command[0] +
            ' is a Windows app execution alias; configure the absolute path of the installed program',
        );
      throw Error('Adapter could not start: ' + (e?.message || e?.code || String(e)));
    }
    const deadline = launchDeadline(launch) ?? Date.now() + budget;
    return new Promise((resolvePromise, reject) => {
      let out = '',
        size = 0,
        stderrSize = 0,
        stderrOverflow = false,
        settled = false,
        stopping = false,
        timer,
        child,
        unregister = () => {};
      const stderrChunks = [];
      const ignore = () => {};
      const release = () => {
        clearTimeout(timer);
        unregister();
        stderrChunks.length = 0;
        if (!child) return;
        child.stdout?.removeListener('data', onData);
        child.stderr?.removeListener('data', onStderr);
        child.removeListener('close', onClose);
        child.removeListener('error', onError);
        child.on('error', ignore);
      };
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        release();
        if (error) reject(error);
        else resolvePromise(value);
      };
      const outcomeOf = work =>
        Promise.resolve(work).then(
          outcome => outcome,
          () => ({ pid: child?.pid ?? null, confirmed: false, scope: 'unknown', reason: 'termination_failed' }),
        );
      const settleStopped = (error, work) =>
        outcomeOf(work).then(outcome => {
          error.termination = outcome;
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(error);
        });
      // Timeout, output overflow, a process error and a launcher-enforced deadline share
      // this path: the tree is terminated first, the call settles once with the outcome.
      const stop = error => {
        if (settled || stopping) return;
        stopping = true;
        clearTimeout(timer);
        void settleStopped(error, terminateProcessTree(child));
      };
      const onData = chunk => {
        if (settled || stopping) return;
        size += chunk.length;
        if (size > ADAPTER_OUTPUT_LIMIT) {
          stop(Error('Adapter output exceeded 1 MiB'));
          return;
        }
        out += chunk.toString();
      };
      const onStderr = chunk => {
        if (settled || stopping || stderrOverflow) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stderrSize += buf.length;
        if (stderrSize > LAUNCHER_STDERR_LIMIT) {
          stderrOverflow = true;
          stderrChunks.length = 0;
          return;
        }
        stderrChunks.push(buf);
      };
      const started = () => Number.isInteger(child?.pid) && child.pid > 0;
      const onError = e => {
        const code = e?.code || e?.message || 'error';
        if (started()) stop(Error('Adapter process error: ' + code + '; operation outcome may be unknown'));
        else settle(Error('Adapter could not start: ' + code));
      };
      const onClose = code => {
        if (settled || stopping) return;
        // Stopped from outside (CLI shutdown or interruption): report that stop's outcome.
        const external = terminationOutcome(child);
        if (external) {
          stopping = true;
          clearTimeout(timer);
          void settleStopped(Error('Adapter stopped: operation outcome may be unknown'), external);
          return;
        }
        if (adapterDeadlineExit(child, code, deadline)) {
          stop(Error(ADAPTER_TIMEOUT));
          return;
        }
        let value;
        try {
          value = JSON.parse(out);
        } catch {
          const stderrPrefix = stderrOverflow ? '' : Buffer.concat(stderrChunks).toString('utf8');
          settle(
            Error(
              isContainmentLauncherFailure(code, out, stderrPrefix, stderrOverflow)
                ? 'Adapter could not start: process containment launcher failed (125)'
                : 'Adapter must return one JSON object on stdout',
            ),
          );
          return;
        }
        if (value?.error?.code === 'quota_exceeded') {
          settle(null, value);
          return;
        }
        if (code !== 0) {
          settle(Error('Adapter exited unsuccessfully (' + code + ')'));
          return;
        }
        settle(null, value);
      };
      try {
        child = spawnProcess(launch[0], launch.slice(1), {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (e) {
        settle(Error('Adapter could not start: ' + (e?.code || e?.message || String(e))));
        return;
      }
      const missing = ['stdin', 'stdout', 'stderr'].filter(name => !child?.[name]);
      if (missing.length) {
        child?.on?.('error', ignore);
        if (Number.isInteger(child?.pid) && child.pid > 0)
          try {
            child.kill('SIGKILL');
          } catch {}
        child = null;
        settle(Error('Adapter could not start: missing stdio (' + missing.join(', ') + ')'));
        return;
      }
      child.on('error', onError);
      child.on('close', onClose);
      child.stdout.on('data', onData);
      child.stderr.on('data', onStderr); // Provider logs may contain secrets; inspect only a bounded prefix for launcher sentinels and never copy stderr into reports.
      child.stdin.on('error', ignore);
      unregister = registerManagedProcess(child, launch);
      if (settled || stopping) return;
      timer = setTimeout(() => stop(Error(ADAPTER_TIMEOUT)), Math.max(1, deadline - Date.now()));
      child.stdin.end(payload);
    });
  })();
}
export function defaultStatePath(mode) {
  return resolveRunMode(mode) === 'adapter' ? '.chalko/adapter-run.json' : '.chalko/demo-run.json';
}
// Former default checkpoint locations, newest first: .vyrun/ (before the rename to CHALKO), then .harness/run.json,
// which only the demo runner used.
export function legacyStatePaths(mode) {
  return resolveRunMode(mode) === 'adapter'
    ? ['.vyrun/adapter-run.json']
    : ['.vyrun/demo-run.json', '.harness/run.json'];
}
export function prepareRun(config = {}, existingState = null, { fresh = false } = {}) {
  const requestedMode = resolveRunMode(config?.mode);
  if (config?.policy?.autoRepair !== undefined && typeof config.policy.autoRepair !== 'boolean')
    throw Error('Invalid policy');
  const requestedAutoRepair = config?.policy?.autoRepair ?? requestedMode !== 'adapter';
  if (!existingState || fresh) return createRun({ ...config, mode: requestedMode });
  validateState(existingState);
  if (existingState.mode !== requestedMode)
    throw Error(
      'Review mode differs from this checkpoint (' +
        existingState.mode +
        ' vs ' +
        requestedMode +
        '). Use a separate state file or --fresh.',
    );
  if (requestedMode === 'adapter') assertReviewScope(existingState, { ...config, mode: requestedMode });
  existingState.policy.autoRepair = requestedAutoRepair;
  return existingState;
}
export async function runSteps({
  state,
  config = {},
  save = async () => {},
  maxSteps = 80,
  now = () => Date.now(),
  execute = callCommand,
}) {
  const initialMode = resolveRunMode(state?.mode);
  if (config?.mode !== undefined && resolveRunMode(config.mode) !== initialMode)
    throw Error(
      'Review mode differs from this checkpoint (' +
        initialMode +
        ' vs ' +
        resolveRunMode(config.mode) +
        '). Use a separate state file or --fresh.',
    );
  let steps = 0;
  while (steps < maxSteps) {
    const mode = resolveRunMode(state?.mode);
    if (config?.mode !== undefined && resolveRunMode(config.mode) !== mode)
      throw Error(
        'Review mode differs from this checkpoint (' +
          mode +
          ' vs ' +
          resolveRunMode(config.mode) +
          '). Use a separate state file or --fresh.',
      );
    const job = nextJob(state, now());
    await save(state);
    if (!job) break;
    let selection;
    try {
      selection = claimJob(state, job.id, now(), config.models || DEFAULT_MODELS);
    } catch (e) {
      state.status = 'awaiting_decision';
      state.reason = e.message;
      await save(state);
      break;
    }
    await save(state); // Persist the idempotency key BEFORE external work.
    try {
      const request = {
        protocol: 'chalko/v1',
        idempotencyKey: job.id,
        job,
        route: selection,
        context: reviewContext(state, job),
        state: mode === 'demo' ? state : undefined,
      };
      let result;
      if (mode === 'demo') result = demoResult(state, job);
      else if (mode === 'adapter')
        result = await execute(config.adapter, request, {
          timeoutMs: config.timeoutMs || 120000,
          cwd: state.project?.root || process.cwd(),
        });
      else throw Error('Invalid run mode: expected demo or adapter');
      if (result?.error?.code === 'quota_exceeded') {
        suspendForQuota(state, job.id, result.error, now());
        await save(state);
        break;
      }
      if (
        mode === 'adapter' &&
        (result?.acceptedRoute?.model !== selection.model || result?.acceptedRoute?.effort !== selection.effort)
      )
        throw Error('Adapter did not acknowledge the selected model / reasoning level');
      applyResult(state, job.id, result, now());
    } catch (e) {
      // A killed mutation may have taken effect. Recovery creates a reconciliation job.
      const t = e?.termination;
      if (t)
        state.processTermination = {
          jobId: job.id,
          pid: Number.isInteger(t.pid) ? t.pid : null,
          confirmed: t.confirmed === true,
          scope: typeof t.scope === 'string' ? t.scope : 'unknown',
          reason: typeof t.reason === 'string' ? t.reason : null,
          at: new Date(now()).toISOString(),
        };
      recoverRun(state, now());
      state.status = 'awaiting_decision';
      state.reason =
        e.message +
        (t && t.confirmed !== true ? ' (process tree termination unconfirmed: ' + (t.reason || 'unknown') + ')' : '');
      await save(state);
      break;
    }
    await save(state);
    steps++;
  }
  nextJob(state, now());
  await save(state);
  return { state, steps };
}
async function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args[i + 1];
  };
  const configPath = await resolveConfigPath(pathOption(args, '--config'));
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (args.includes('--demo')) config.mode = 'demo';
  const mode = resolveRunMode(config.mode);
  const explicitState = pathOption(args, '--state');
  const path = resolve(explicitState ?? defaultStatePath(mode));
  const release = explicitState
    ? await ownCheckpoint(path)
    : await ownCheckpointMigrating(
        path,
        legacyStatePaths(mode).map(legacy => resolve(legacy)),
      );
  try {
    const state = prepareRun(config, await loadState(path), { fresh: args.includes('--fresh') });
    if (args.includes('--pause')) pauseRun(state);
    else {
      if (args.includes('--resume')) resumeRun(state);
      const options = { state, config, save: s => saveState(path, s), maxSteps: Number(option('--steps', '80')) };
      if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1 || options.maxSteps > 10000)
        throw Error('steps must be between 1 and 10000');
      if (args.includes('--watch')) {
        const { watchRun } = await import('../src/worker.mjs');
        await watchRun(options);
      } else await runSteps(options);
    }
    await saveState(path, state);
    console.log(
      JSON.stringify(
        {
          statePath: path,
          status: state.status,
          phase: state.phase,
          pass: state.pass,
          calls: state.calls,
          findings: state.findings.length,
          retryAt: state.retryAt,
          reason: state.reason,
        },
        null,
        2,
      ),
    );
  } finally {
    await release();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
