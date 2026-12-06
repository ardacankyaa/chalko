import path from 'node:path';
import { existsSync, createReadStream } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { runCommand } from './process.mjs';
import { runAntigravityAcp } from './antigravity-acp.mjs';
import { ANTIGRAVITY_PINNED, evaluateAdapterContract } from '../../src/adapter-contract.mjs';
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNT = n => Number.isSafeInteger(n) && n >= 0;
const SOURCES = {
  headless: 'https://www.antigravity.google/docs/cli/headless/',
  permissions: 'https://www.antigravity.google/docs/permissions/?tab=cli',
  reference: 'https://www.antigravity.google/docs/cli/reference/',
  quotaMetadata: 'https://antigravity.google/docs/cli/commands/usage/',
};
// This digest identifies the Windows x64 1.5.3 build whose Google LLC Authenticode
// signature was checked as valid when the build was qualified.
export const ANTIGRAVITY_QUALIFIED_BUILD = Object.freeze({
  version: ANTIGRAVITY_PINNED.version,
  size: ANTIGRAVITY_PINNED.size,
  sha256: ANTIGRAVITY_PINNED.sha256,
});
export const ANTIGRAVITY_QUALIFIED_MODELS = ANTIGRAVITY_PINNED.models;
const installedExecutable = () =>
  path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');
export const ANTIGRAVITY_CAPABILITIES = Object.freeze({
  nativeExecution: true,
  qualification: Object.freeze({
    platform: ANTIGRAVITY_PINNED.platform,
    arch: ANTIGRAVITY_PINNED.arch,
    build: ANTIGRAVITY_QUALIFIED_BUILD,
    models: ANTIGRAVITY_QUALIFIED_MODELS,
    purposes: Object.freeze(['inline-review', 'edit-proposal']),
  }),
  resume: Object.freeze({ protocolSupported: true, verifiedLive: true }),
  quota: Object.freeze({ typedResetContract: false, verifiedLive: false }),
  blockers: Object.freeze([
    'Native ACP usage, quota principal and same-profile quota recovery remain unknown.',
    'Native execution is qualified only for the pinned Windows x64 build and model with bounded inline source review or host-applied edit proposals.',
    'Swarm is disabled; intrinsic send_message remains available and any observed tool request disqualifies the turn.',
  ]),
  contract: evaluateAdapterContract({
    adapter: 'antigravity',
    clientMode: 'antigravity-cli',
    clientVersion: ANTIGRAVITY_PINNED.version,
    model: ANTIGRAVITY_PINNED.models[0],
    platform: ANTIGRAVITY_PINNED.platform,
    arch: ANTIGRAVITY_PINNED.arch,
  }),
  sources: Object.freeze(SOURCES),
});
const rootValid = root => typeof root === 'string' && path.isAbsolute(root) && !/[\0\r\n]/.test(root);
function bounds(options) {
  if (!rootValid(options?.root)) throw Error('Invalid root');
  if (
    options.executable !== undefined &&
    (typeof options.executable !== 'string' ||
      !path.isAbsolute(options.executable) ||
      /[\0\r\n]/.test(options.executable))
  )
    throw Error('Invalid executable');
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 3600000)
  )
    throw Error('Invalid timeout');
}
export async function inspectAntigravity(options, { execute = runCommand } = {}) {
  const base = {
    adapter: 'antigravity',
    ...ANTIGRAVITY_CAPABILITIES,
    nativeExecution: false,
    installed: false,
    version: null,
  };
  try {
    bounds(options);
    const deadline = Date.now() + (options.timeoutMs ?? 10000);
    const installed =
      process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
        : path.join(homedir(), '.local', 'bin', 'agy');
    const executable = options.executable ?? (existsSync(installed) ? installed : 'agy');
    const probe = async flag => {
      const left = deadline - Date.now();
      if (left < 1) throw Error('deadline');
      return execute({
        command: [executable, flag],
        cwd: options.root,
        timeoutMs: Math.min(10000, left),
        maxOutputBytes: flag === '--help' ? 32768 : 4096,
      });
    };
    const version = await probe('--version');
    if (version.status !== 'passed' || !/^\d+\.\d+\.\d+$/.test(version.output.trim())) return base;
    const value = version.output.trim();
    const help = await probe('--help');
    return {
      ...base,
      installed: true,
      version: value,
      protocolFlagsPresent:
        help.status === 'passed' &&
        ['--input-format', '--output-format', '--conversation'].every(flag => help.output.includes(flag)),
    };
  } catch {
    return base;
  }
}
// SHA-256 of a ~225 MB executable takes a while, and a run verifies the build before
// every provider call. The digest is memoized per process, one entry per canonical
// (realpath) location, and reused only while dev, ino, ctimeNs, size and mtimeNs are
// all unchanged. ctime changes on in-place edits and on replacement even when mtime is
// restored. It is kept in memory only: an on-disk cache would let a stale or tampered
// file vouch for a binary that was not just read.
const digestCache = new Map();
// Without a stable file identity (ino 0 or no dev, as some filesystems report) metadata
// cannot prove the file is unchanged, so such a file is always hashed again.
const stableIdentity = st => typeof st.ino === 'bigint' && st.ino > 0n && typeof st.dev === 'bigint';
const statKey = st => [st.dev, st.ino, st.ctimeNs, st.size, st.mtimeNs].join('|');
export const clearAntigravityDigestCache = () => digestCache.clear();

/** Hash installed bytes without executing metadata, within the original deadline.
 * expected, createStream and normalizeStat are trusted embedding/test seams; the production wrapper
 * always pins the independently authenticated build above and refuses custom
 * executable paths.
 */
export async function verifyAntigravityBuild(
  { executable, deadline, signal } = {},
  { expected = ANTIGRAVITY_QUALIFIED_BUILD, createStream = createReadStream, normalizeStat = st => st } = {},
) {
  const blocked = reason => ({ qualified: false, reason });
  if (signal?.aborted) return blocked('interrupted');
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return blocked('timeout');
  const controller = new AbortController();
  let timer, interrupt;
  const interrupted = new Promise(resolve => {
    interrupt = resolve;
  });
  const abort = () => {
    controller.abort();
    interrupt(blocked('interrupted'));
  };
  signal?.addEventListener('abort', abort, { once: true });
  const inspect = async () => {
    try {
      const before = normalizeStat(await lstat(executable, { bigint: true }));
      if (controller.signal.aborted || signal?.aborted) return blocked('interrupted');
      if (Date.now() >= deadline) return blocked('timeout');
      if (!before.isFile() || before.isSymbolicLink() || before.size !== BigInt(expected.size))
        return blocked('antigravity_build_unqualified');
      const location = await realpath(executable),
        fingerprint = statKey(before),
        cached = digestCache.get(location);
      let sha256 = stableIdentity(before) && cached?.fingerprint === fingerprint ? cached.sha256 : undefined,
        size = expected.size;
      if (sha256 === undefined) {
        // Hash and stat the same open handle so the digest belongs to the file actually read.
        const handle = await open(executable, 'r');
        try {
          const opened = normalizeStat(await handle.stat({ bigint: true }));
          if (!opened.isFile() || statKey(opened) !== fingerprint) return blocked('antigravity_build_unqualified');
          const hash = createHash('sha256');
          size = 0;
          for await (const chunk of createStream(executable, {
            fd: handle,
            autoClose: false,
            signal: controller.signal,
          })) {
            if (Date.now() >= deadline) return blocked('timeout');
            size += chunk.length;
            if (size > expected.size) return blocked('antigravity_build_unqualified');
            hash.update(chunk);
          }
          sha256 = hash.digest('hex');
          const done = normalizeStat(await handle.stat({ bigint: true }));
          if (statKey(done) !== fingerprint) return blocked('antigravity_build_unqualified');
        } finally {
          await handle.close().catch(() => {});
        }
      }
      // Resolve the location before the last stat so no async gap follows the final
      // cancellation and deadline checks.
      const again = await realpath(executable),
        after = normalizeStat(await lstat(executable, { bigint: true }));
      if (signal?.aborted || controller.signal.aborted) return blocked('interrupted');
      if (Date.now() >= deadline) return blocked('timeout');
      if (
        size !== expected.size ||
        sha256 !== expected.sha256 ||
        statKey(after) !== fingerprint ||
        after.isSymbolicLink() ||
        again !== location
      )
        return blocked('antigravity_build_unqualified');
      if (stableIdentity(before)) digestCache.set(location, { fingerprint, sha256 });
      return { qualified: true, version: expected.version, size, sha256 };
    } catch {
      return blocked(
        signal?.aborted ? 'interrupted' : Date.now() >= deadline ? 'timeout' : 'antigravity_build_unqualified',
      );
    }
  };
  try {
    return await Promise.race([
      inspect(),
      interrupted,
      new Promise(resolve => {
        timer = setTimeout(
          () => {
            controller.abort();
            resolve(blocked('timeout'));
          },
          Math.max(1, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}
/** Only the qualified default installation may enter the private ACP transport.
 * Global help, usage and metadata never authorize execution; the helper retains
 * its private version check, advertised-model ACK and durable session checkpoint.
 */
export async function runAntigravity(options, deps = {}) {
  const blocked = reason => ({
    status: 'blocked',
    text: '',
    sessionId: options?.sessionId ?? null,
    usage: null,
    reason,
    providerInvoked: false,
    command: [],
    exitCode: null,
  });
  try {
    bounds(options);
    if (typeof options.prompt !== 'string' || !options.prompt.trim() || Buffer.byteLength(options.prompt) > 128 * 1024)
      throw Error('Invalid prompt');
    if (options.sessionId !== undefined && !SESSION.test(options.sessionId)) throw Error('Invalid session');
    if (options.readOnly !== undefined && typeof options.readOnly !== 'boolean') throw Error('Invalid readonly');
  } catch {
    return blocked('invalid_options');
  }
  if (
    !ANTIGRAVITY_QUALIFIED_MODELS.includes(options.model) ||
    !['inline-review', 'edit-proposal'].includes(options.purpose) ||
    options.readOnly === false ||
    options.executable !== undefined ||
    options.effort !== undefined ||
    options.maxTokens != null ||
    options.maxBudgetUsd !== undefined ||
    (options.registeredProductChecks !== undefined && options.registeredProductChecks !== false) ||
    (options.concurrency !== undefined && options.concurrency !== 1) ||
    ['imageInputs', 'imagePaths', 'imageContent', 'imageReceipts'].some(key => options[key] !== undefined)
  )
    return blocked('unsupported_antigravity_request');
  if ((deps.platform ?? process.platform) !== 'win32' || (deps.arch ?? process.arch) !== 'x64')
    return blocked('antigravity_build_unqualified');
  const deadline = Date.now() + (options.timeoutMs ?? 180000),
    signal = deps.signal,
    executable = installedExecutable();
  if (signal?.aborted) return blocked('interrupted');
  let build;
  try {
    build = await (deps.verifyBuild ?? verifyAntigravityBuild)({ executable, deadline, signal });
  } catch {
    return blocked('antigravity_build_unqualified');
  }
  if (signal?.aborted) return blocked('interrupted');
  const remaining = deadline - Date.now();
  if (remaining < 1) return blocked('timeout');
  if (
    build?.qualified !== true ||
    Object.entries(ANTIGRAVITY_QUALIFIED_BUILD).some(([key, value]) => build[key] !== value)
  )
    return blocked(build?.reason ?? 'antigravity_build_unqualified');
  return (deps.runAcp ?? runAntigravityAcp)(
    { ...options, readOnly: true, executable, timeoutMs: remaining },
    { ...deps, deadline },
  );
}
function usage(raw) {
  const base = {
    source: 'provider_reported',
    adapter: 'antigravity',
    scope: 'session_cumulative',
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    reasoningOutputTokens: null,
    totalInputTokens: null,
    totalBudgetTokens: null,
    accountingStatus: 'unknown',
    reason: 'missing_provider_counters',
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const input = raw.input_tokens,
    output = raw.output_tokens,
    cache = raw.cache_read_tokens,
    thinking = raw.thinking_tokens,
    total = raw.total_tokens;
  if (
    ![input, output, cache, thinking, total].every(COUNT) ||
    cache > input ||
    thinking > output ||
    input + output !== total
  )
    return { ...base, reason: 'invalid_provider_counters' };
  return {
    ...base,
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cache,
    reasoningOutputTokens: thinking,
    totalInputTokens: input,
    totalBudgetTokens: total,
    accountingStatus: 'complete',
    reason: undefined,
  };
}
/** Decode recorded documented NDJSON, not a permission or execution grant.
 * Headless metadata is cumulative across a resumed/streaming conversation.
 * https://www.antigravity.google/docs/cli/headless/#common-mistakes
 */
export function parseAntigravityEvents(output, { exitCode = null, maxOutputBytes = 1048576 } = {}) {
  const blocked = reason => ({ status: 'blocked', text: '', sessionId: null, usage: null, reason, exitCode });
  if (typeof output !== 'string' || Buffer.byteLength(output) > maxOutputBytes)
    return blocked('invalid_provider_output');
  let sessionId = null,
    terminal = null;
  try {
    for (const line of output.split(/\r?\n/).filter(x => x.trim())) {
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error('event');
      if (event.event === 'init' && event.conversation_id) {
        if (!SESSION.test(event.conversation_id) || (sessionId && sessionId !== event.conversation_id))
          throw Error('session');
        sessionId = event.conversation_id;
      }
      if (event.event === 'result') {
        if (terminal || !event.result || typeof event.result !== 'object' || Array.isArray(event.result))
          throw Error('terminal');
        terminal = event.result;
        if (terminal.conversation_id) {
          if (!SESSION.test(terminal.conversation_id) || (sessionId && sessionId !== terminal.conversation_id))
            throw Error('session');
          sessionId = terminal.conversation_id;
        }
      }
    }
  } catch {
    return blocked('invalid_provider_output');
  }
  if (!terminal) return { ...blocked('missing_provider_result'), sessionId };
  const completed = exitCode === 0 && terminal.status === 'SUCCESS' && typeof terminal.response === 'string';
  return {
    status: completed ? 'completed' : 'blocked',
    text: typeof terminal.response === 'string' ? terminal.response : '',
    sessionId,
    usage: usage(terminal.usage),
    exitCode,
    reason: completed ? null : 'antigravity_' + String(terminal.status ?? 'invalid').toLowerCase(),
  };
}
