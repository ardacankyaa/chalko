// Runs project checks and reviewer CLIs with a time limit, an output limit and a clean end: when a command stops or finishes,
// processes it started are stopped too, so a dev server it forgot cannot keep a port, a file or the folder open.
//
// POSIX: the command leads its own process group, and the whole group is signalled.
// Windows: `taskkill /T /F` stops the command's tree while it runs. Children that outlive it are found by their parent process
// id (Windows keeps it after the parent exits) and their start time, which rules out a reused id. A descendant whose own parent
// exited first, and that also let go of the command's output, cannot be traced this way and may survive.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { resolveProgram } from './program.mjs';

const run = promisify(execFile);
const KILL_GRACE_MS = 1000;
// After the command exits, how long a descendant may hold its output open before it counts as left behind.
const LINGER_MS = 1500;

/** Variables project code needs: host paths and locale. Provider credentials and Node preload options stay out. */
const CHECK_ENV = new Set(
  [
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
    // A check that runs chalko itself must see that it runs inside the gate.
    'CHALKO_GATE_ACTIVE',
  ].map(name => name.toUpperCase()),
);

const pathOf = (env, platform) =>
  env.PATH ??
  (platform === 'win32' ? Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] : undefined) ??
  '';
const absoluteEntries = (value, platform) =>
  value
    .split(delimiter)
    .map(raw => (platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw))
    .filter(entry => isAbsolute(entry));

/** The environment for a project check: the allowed variables and the absolute PATH entries of the source environment. */
export function checkEnvironment(source = process.env, platform = process.platform) {
  const env = { PATH: absoluteEntries(pathOf(source, platform), platform).join(delimiter) };
  for (const [key, value] of Object.entries(source))
    if (CHECK_ENV.has(key.toUpperCase()) && key.toUpperCase() !== 'PATH') env[key] = value;
  return env;
}

/** `node` runs this Node; on Windows `npm` runs npm's JavaScript entry, since npm.cmd would need cmd.exe. */
export function executableCommand(argv, { env = process.env, platform = process.platform } = {}) {
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg || arg.includes('\0')))
    throw Error('A command must be a nonempty list of arguments');
  if (argv[0] === 'node') return [process.execPath, ...argv.slice(1)];
  if (platform === 'win32' && argv[0] === 'npm') {
    const folders = [dirname(process.execPath), ...absoluteEntries(pathOf(env, platform), platform)];
    const entry = folders.map(folder => join(folder, 'node_modules/npm/bin/npm-cli.js')).find(existsSync);
    if (!entry) throw Error('npm-cli.js was not found next to Node or on PATH');
    return [process.execPath, entry, ...argv.slice(1)];
  }
  return argv;
}

/**
 * Process ids of every live descendant of root started at or after since, found through parent process ids. When root has
 * exited (at until), its id may already belong to a new process, so only children started before that count.
 */
async function windowsDescendants(root, since, until) {
  const script =
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().ToString(\'o\'))" }';
  let stdout;
  try {
    ({ stdout } = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch {
    return [];
  }
  const children = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [pid, parent, created] = line.trim().split(' ');
    const at = Date.parse(created);
    // A process started before the command cannot be its descendant: its parent id was reused.
    if (!pid || !(at >= since - 1000)) continue;
    if (until !== null && parent === String(root) && at > until) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ pid, at });
  }
  const found = [];
  const queue = [String(root)];
  while (queue.length)
    for (const { pid } of children.get(queue.shift()) ?? [])
      if (!found.includes(pid)) {
        found.push(pid);
        queue.push(pid);
      }
  return found;
}

/**
 * Stops a command and everything it started. exitedAt is when the command itself exited, if it has: its id is then left out,
 * since it may belong to another process by now.
 */
export async function killTree(pid, { since = Date.now(), exitedAt = null, platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (platform !== 'win32') {
    const signal = name => {
      try {
        process.kill(-pid, name);
        return true;
      } catch {
        return false;
      }
    };
    if (!signal('SIGTERM')) return;
    await new Promise(done => setTimeout(done, KILL_GRACE_MS));
    signal('SIGKILL');
    return;
  }
  const pids = [...(exitedAt === null ? [String(pid)] : []), ...(await windowsDescendants(pid, since, exitedAt))];
  if (!pids.length) return;
  const args = pids.flatMap(id => ['/PID', id]);
  await run('taskkill.exe', [...args, '/T', '/F'], { windowsHide: true, timeout: 15000 }).catch(() => {});
}

// Past the limit, a check's output keeps its first and last halves and, from the part in between, the lines it was asked to
// keep, such as a test runner's summary, up to this much. A partial line longer than this is not kept.
const KEPT_LINE_BYTES = 64 * 1024;
const NEWLINE = 0x0a;
/** A UTF-8 byte that continues a character rather than starting one. */
const continues = (/** @type {number | undefined} */ byte) => byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * Where the head of an output ends, at or before byte at: never inside a character. With lines to keep, it ends where the line
 * it would cut starts, and before the lines to keep just before that one, so that line and a run such as a test summary reach
 * the middle whole, where the lines to keep are found. A line that starts more than KEPT_LINE_BYTES back is cut at a character.
 * @param {Buffer} bytes
 * @param {number} at
 * @param {RegExp | null} keep
 */
function headEnd(bytes, at, keep) {
  let end = at;
  while (end > at - 3 && end > 0 && continues(bytes[end])) end--;
  if (!keep) return end;
  const low = Math.max(0, at - KEPT_LINE_BYTES);
  const window = bytes.subarray(low, at);
  // The start of the line the head would cut, just after a newline; with none in reach, the head ends at a character.
  let start = window.lastIndexOf(NEWLINE) + 1;
  if (!start) return end;
  while (start >= 2) {
    const before = window.lastIndexOf(NEWLINE, start - 2);
    if (before < 0 && low > 0) break;
    if (!keep.test(window.subarray(before + 1, start - 1).toString('utf8'))) break;
    start = before + 1;
  }
  return low + start;
}

/**
 * Output collected within a byte limit by keeping its ends. A test run that prints more than the limit is not a failure, and what
 * decides how it went is at its end: the runner's summary and the last lines of its log. The output arrives in chunks that may
 * end inside a character, so the ends are cut at characters and the middle is decoded as one stream: a summary line is read the
 * same however its bytes arrive.
 * @param {number} limit
 * @param {RegExp | null} keep lines of the left-out middle to keep, in order
 */
export function boundedOutput(limit, keep = null) {
  const half = Math.max(1, Math.floor(limit / 2));
  let head = [];
  let headSize = 0;
  let headDone = false;
  let tail = [];
  let tailSize = 0;
  let omitted = 0;
  const decoder = new StringDecoder('utf8');
  // The line of the middle being read, or null inside one that is not: the rest of a line the head cut, or one too long to keep.
  /** @type {string | null} */
  let pending = null;
  const kept = [];
  let keptSize = 0;
  /** @param {Buffer} bytes */
  const drop = bytes => {
    omitted += bytes.length;
    if (!keep) return;
    let text = decoder.write(bytes);
    if (pending === null) {
      const end = text.indexOf('\n');
      if (end < 0) return;
      text = text.slice(end + 1);
      pending = '';
    }
    const lines = (pending + text).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (keep.test(line) && keptSize + line.length < KEPT_LINE_BYTES) {
        kept.push(line);
        keptSize += line.length + 1;
      }
    }
    if (pending.length > KEPT_LINE_BYTES) pending = null;
  };
  return {
    /** @param {Buffer} data */
    push(data) {
      if (!headDone) {
        head.push(data);
        headSize += data.length;
        if (headSize < half) return;
        const bytes = head.length === 1 ? head[0] : Buffer.concat(head);
        const end = headEnd(bytes, half, keep);
        head = [bytes.subarray(0, end)];
        headSize = end;
        headDone = true;
        pending = end === 0 || bytes[end - 1] === NEWLINE ? '' : null;
        data = bytes.subarray(end);
        if (!data.length) return;
      }
      tail.push(data);
      tailSize += data.length;
      if (tailSize <= half) return;
      while (tailSize > half) {
        const extra = tailSize - half;
        if (tail[0].length <= extra) {
          drop(tail[0]);
          tailSize -= tail[0].length;
          tail = tail.slice(1);
        } else {
          drop(tail[0].subarray(0, extra));
          tail[0] = tail[0].subarray(extra);
          tailSize -= extra;
        }
      }
      // The tail starts at a character: the rest of one the cut went into follows its start into the middle.
      for (let n = 0; n < 3 && tail.length && continues(tail[0][0]); n++) {
        drop(tail[0].subarray(0, 1));
        tail[0] = tail[0].subarray(1);
        tailSize -= 1;
        if (!tail[0].length) tail = tail.slice(1);
      }
    },
    get omitted() {
      return omitted;
    },
    text() {
      if (!omitted) return Buffer.concat([...head, ...tail]).toString('utf8');
      const start = Buffer.concat(head).toString('utf8');
      const end = Buffer.concat(tail).toString('utf8');
      // The line the tail starts in began in the middle: when it is one to keep, its start goes before the tail.
      let joined = '';
      if (keep && pending) {
        const first = end.indexOf('\n');
        const line = pending + (first < 0 ? end : end.slice(0, first));
        if (keep.test(line) && keptSize + pending.length < KEPT_LINE_BYTES) joined = pending;
      }
      return (
        start +
        '\n[Chalko left out ' +
        omitted +
        ' bytes of output here]\n' +
        kept.map(line => line + '\n').join('') +
        joined +
        end
      );
    },
  };
}

/**
 * Runs one command and resolves with its result; it never rejects.
 * @param {{ command: string[], cwd: string, timeoutMs?: number, maxOutputBytes?: number, keepOutputEnds?: boolean,
 *   keepLines?: RegExp, input?: string, maxInputBytes?: number, separateErrors?: boolean, env?: Record<string, string>,
 *   signal?: AbortSignal }} request
 *   separateErrors keeps standard error out of output, for a program whose output is parsed line by line. Output past
 *   maxOutputBytes stops the command, unless keepOutputEnds is set: the command then runs to its end and its output keeps the
 *   ends and the keepLines of the middle (boundedOutput).
 * @returns {Promise<{ command: string[], startedAt: string, finishedAt: string, exitCode: number | null,
 *   status: 'passed' | 'failed' | 'blocked', output: string, errors?: string, reason: string | null }>}
 */
export async function runCommand({
  command,
  cwd,
  timeoutMs = 120000,
  maxOutputBytes = 1024 * 1024,
  keepOutputEnds = false,
  keepLines = null,
  input,
  maxInputBytes = 65536,
  separateErrors = false,
  env = checkEnvironment(),
  signal,
}) {
  const started = Date.now();
  const result = (status, extra) => ({
    command,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    exitCode: null,
    status,
    output: '',
    reason: null,
    ...extra,
  });
  let argv;
  try {
    if (!(timeoutMs >= 1) || !(maxOutputBytes >= 1)) throw Error('A command needs positive time and output limits');
    if (input !== undefined && (typeof input !== 'string' || Buffer.byteLength(input) > maxInputBytes))
      throw Error('Command input must be text of at most ' + Math.floor(maxInputBytes / 1024) + ' KiB');
    argv = executableCommand(command, { env });
    argv[0] = await resolveProgram(argv[0], { cwd, env, searchPath: pathOf(env, process.platform) });
  } catch (error) {
    return result('blocked', { reason: error.message });
  }
  if (signal?.aborted) return result('blocked', { reason: 'Stopped before it started' });

  return new Promise(resolvePromise => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise(result('blocked', { reason: 'Could not start: ' + error.message }));
      return;
    }
    const chunks = keepOutputEnds ? boundedOutput(maxOutputBytes, keepLines) : [];
    const errorChunks = keepOutputEnds ? boundedOutput(maxOutputBytes, keepLines) : [];
    const textOf = into => (Array.isArray(into) ? Buffer.concat(into).toString('utf8') : into.text());
    let size = 0;
    let reason = null;
    let exitCode = null;
    let settled = false;
    let stopping = null;
    let lingerTimer = null;
    let exitedAt = null;

    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(lingerTimer);
      signal?.removeEventListener('abort', onAbort);
      // The group may still hold processes that let go of the output; on POSIX one signal reaches them all.
      const cleanup =
        stopping ??
        (process.platform === 'win32' ? Promise.resolve() : killTree(child.pid, { since: started, exitedAt }));
      cleanup.then(() =>
        resolvePromise(
          result(error ? 'blocked' : exitCode === 0 && !reason ? 'passed' : 'failed', {
            exitCode,
            output: textOf(chunks),
            ...(separateErrors ? { errors: textOf(errorChunks) } : {}),
            reason: error ? 'Could not start: ' + error.message : reason,
          }),
        ),
      );
    };
    const stop = why => {
      if (stopping || settled) return;
      reason = why;
      stopping = killTree(child.pid, { since: started, exitedAt }).then(() => {
        // Streams held by a process that could not be stopped must not keep the result waiting.
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish();
        }, 200);
      });
    };
    const onAbort = () => stop('Stopped');
    const timer = setTimeout(() => stop('Timed out after ' + Math.round(timeoutMs / 1000) + ' s'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    const collect = into => data => {
      if (stopping) return;
      size += data.length;
      if (size > maxOutputBytes && !keepOutputEnds) return stop('Output exceeded ' + maxOutputBytes + ' bytes');
      into.push(data);
    };
    child.stdout.on('data', collect(chunks));
    child.stderr.on('data', collect(separateErrors ? errorChunks : chunks));
    child.once('error', error => finish(error));
    child.once('exit', code => {
      exitCode = code;
      exitedAt = Date.now();
      // Output still open after the command exited means a descendant holds it: stop what is left.
      lingerTimer = setTimeout(() => {
        if (settled || stopping) return;
        stopping = killTree(child.pid, { since: started, exitedAt }).then(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish();
        });
      }, LINGER_MS);
    });
    child.once('close', () => finish());
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * Starts a long-running command, such as the project's dev server, and returns a handle to stop it with everything it started.
 * It never rejects: a command that cannot start is returned with its reason. The last 8 KiB of output are kept for error messages.
 * @param {{ command: string[], cwd: string, env?: Record<string, string> }} request
 * @returns {Promise<{ reason: string | null, exited: () => string | null, output: () => string, stop: () => Promise<void> }>}
 */
export async function startService({ command, cwd, env = checkEnvironment() }) {
  const started = Date.now();
  const idle = reason => ({ reason, exited: () => reason, output: () => '', stop: async () => {} });
  let argv;
  try {
    argv = executableCommand(command, { env });
    argv[0] = await resolveProgram(argv[0], { cwd, env, searchPath: pathOf(env, process.platform) });
  } catch (error) {
    return idle(error.message);
  }
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return idle('Could not start: ' + error.message);
  }
  let output = '';
  let exited = null;
  let exitedAt = null;
  const keep = data => {
    output = (output + data).slice(-8192);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.once('error', error => {
    exited ??= 'could not start: ' + error.message;
  });
  child.once('exit', (code, signal) => {
    exitedAt = Date.now();
    exited ??= code === null ? 'stopped by ' + signal : 'exit code ' + code;
  });
  let stopping = null;
  const stop = () =>
    (stopping ??= killTree(child.pid, { since: started, exitedAt }).finally(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }));
  return { reason: null, exited: () => exited, output: () => output, stop };
}
