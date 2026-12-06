import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, lstat, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveHostProgram } from './host-program.mjs';
import { realPathOfNearest } from './real-path.mjs';
import { startOpenCodeRelay, OPENCODE_ANONYMOUS_MODELS } from './opencode-relay.mjs';
import {
  prepareProcessLaunch,
  runCommand,
  registerManagedProcess,
  terminateProcessTree,
  terminationOutcome,
  processLaunchTimedOut,
  processSignal,
} from './process.mjs';

// Qualified against anomalyco/opencode v1.18.31: cli/cmd/run.ts,
// config/{config,paths,managed}.ts, tool/registry.ts and core/global.ts.
// Inline snapshots/proposals only: the host validates and applies any edits.
export const OPENCODE_VERSION = '1.18.31';
const SESSION = /^ses_[A-Za-z0-9]{1,100}$/;
const MODEL = /^opencode\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const billingCodes = new Set([
  'insufficient_quota',
  'insufficient_balance',
  'billing_hard_limit_reached',
  'credit_balance_exhausted',
]);

/** Trust typed APIError fields and JSON codes, never human-readable error prose. */
export function classifyOpenCodeError(event, now = Date.now()) {
  const source = 'opencode_1.18.31_run_json';
  const unknown = reason => ({ kind: 'unknown', reason, source, retryAt: null });
  if (event?.type !== 'error' || event.error?.name !== 'APIError' || !object(event.error.data))
    return unknown('opencode_untyped_error');
  const data = event.error.data;
  let body;
  try {
    if (typeof data.responseBody === 'string' && data.responseBody.length <= 65536)
      body = JSON.parse(data.responseBody);
  } catch {}
  if (data.statusCode === 402 || [body?.error?.code, body?.error?.type].some(code => billingCodes.has(code)))
    return { kind: 'billing', reason: 'opencode_billing_or_credit_limit', source, retryAt: null };
  if (data.statusCode !== 429) return unknown('opencode_provider_failed');
  if (!object(data.responseHeaders)) return unknown('opencode_rate_limit_without_retry_deadline');
  const headers = Object.entries(data.responseHeaders).filter(([key]) => key.toLowerCase() === 'retry-after');
  if (headers.length !== 1 || typeof headers[0][1] !== 'string')
    return unknown('opencode_rate_limit_without_retry_deadline');
  const value = headers[0][1].trim();
  // RFC Retry-After is integer seconds or an HTTP-date, never relative prose.
  const deadline = /^\d{1,12}$/.test(value)
    ? now + Number(value) * 1000
    : /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
      ? Date.parse(value)
      : NaN;
  if (!Number.isFinite(deadline) || deadline <= now || deadline > 253402300799000)
    return unknown('opencode_rate_limit_without_retry_deadline');
  return { kind: 'quota', reason: 'opencode_rate_limit', source, retryAt: new Date(deadline).toISOString() };
}

async function stat(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
async function checkedDirectory(folder) {
  const resolved = path.resolve(folder);
  let cursor = path.parse(resolved).root;
  for (const segment of path.relative(cursor, resolved).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    let info = await stat(cursor);
    if (!info) {
      try {
        await mkdir(cursor, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      info = await lstat(cursor);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw Error('Unsafe isolation directory');
  }
  return resolved;
}
async function cleanAncestors(folder) {
  let cursor = folder;
  for (;;) {
    for (const name of ['.opencode', 'opencode.json', 'opencode.jsonc'])
      if (await stat(path.join(cursor, name))) throw Error('Inherited OpenCode project configuration');
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}
const HOST_ENV = new Set([
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'PROGRAMDATA',
  'COMSPEC',
  'PATHEXT',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
]);
function isolatedEnvironment(base, source, config) {
  const env = {};
  for (const [key, value] of Object.entries(source))
    if (typeof value === 'string' && HOST_ENV.has(key.toUpperCase())) env[key] = value;
  Object.assign(env, {
    HOME: path.join(base, 'home'),
    USERPROFILE: path.join(base, 'home'),
    XDG_CONFIG_HOME: path.join(base, 'config'),
    XDG_DATA_HOME: path.join(base, 'data'),
    XDG_CACHE_HOME: path.join(base, 'cache'),
    XDG_STATE_HOME: path.join(base, 'state'),
    APPDATA: path.join(base, 'appdata'),
    LOCALAPPDATA: path.join(base, 'localappdata'),
    TEMP: path.join(base, 'tmp'),
    TMP: path.join(base, 'tmp'),
    TMPDIR: path.join(base, 'tmp'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_PERMISSION: JSON.stringify({ '*': 'deny' }),
    OPENCODE_AUTH_CONTENT: '{}',
    OPENCODE_DB: path.join(base, 'data', 'opencode', 'chalko.db'),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    NPM_CONFIG_OFFLINE: 'true',
    NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    NPM_CONFIG_USERCONFIG: path.join(base, 'no-user.npmrc'),
    NPM_CONFIG_GLOBALCONFIG: path.join(base, 'no-global.npmrc'),
    OPENCODE_DISABLE_AUTOCOMPACT: 'true',
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: 'true',
    OPENCODE_PURE: 'true',
    NO_COLOR: '1',
  });
  return env;
}

/** Inspect paths/metadata only; never import user config or read credentials. */
export async function inspectOpenCodeIsolation({ root, isolationRoot, env = process.env } = {}) {
  if (process.platform === 'darwin') throw Error('macOS managed preferences are not qualified');
  const canonical = await realpath(root);
  // The default runtime lives under the real system temp folder. A requested path is used as given, so a linked ancestor
  // is still refused below, but the overlap test compares real paths: an alias of the task tree (a Windows 8.3 short
  // name such as RUNNER~1, or a linked folder) must not pass as a disjoint runtime directory.
  const candidate = path.resolve(
    isolationRoot ??
      path.join(
        await realpath(tmpdir()),
        'chalko-opencode',
        createHash('sha256').update(canonical).digest('hex').slice(0, 32),
      ),
  );
  const real = await realPathOfNearest(candidate);
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  };
  if (contains(canonical, real) || contains(real, canonical))
    throw Error('Runtime and task directories must be disjoint');
  const base = await checkedDirectory(candidate);
  // Even disabled project discovery is rejected here: custom tool imports run
  // before tool permissions. The private cwd has no project source or secrets.
  await cleanAncestors(base);
  const managed =
    process.platform === 'win32'
      ? path.join(env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData', 'opencode')
      : '/etc/opencode';
  const managedPaths = new Set([
    managed,
    ...(process.platform === 'win32'
      ? [path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'opencode'), 'C:\\ProgramData\\opencode']
      : []),
  ]);
  for (const location of managedPaths) {
    const managedInfo = await stat(location);
    if (managedInfo && (managedInfo.isSymbolicLink() || !managedInfo.isDirectory() || (await readdir(location)).length))
      throw Error('Managed OpenCode configuration is unsupported');
  }
  for (const part of ['home', 'config', 'data', 'cache', 'state', 'tmp', 'appdata', 'localappdata', 'cwd'])
    await checkedDirectory(path.join(base, part));
  await cleanAncestors(path.join(base, 'cwd'));
  for (const name of ['no-user.npmrc', 'no-global.npmrc'])
    if (await stat(path.join(base, name))) throw Error('Unexpected npm configuration');
  for (const part of ['data', 'cache', 'state', 'appdata', 'localappdata'])
    await checkedDirectory(path.join(base, part, 'opencode'));
  for (const part of ['appdata', 'localappdata'])
    if ((await readdir(path.join(base, part, 'opencode'))).length) throw Error('Unexpected private application state');
  const configDir = await checkedDirectory(path.join(base, 'config', 'opencode'));
  for (const name of await readdir(configDir)) {
    if (!['.gitignore', 'package.json', 'package-lock.json', 'node_modules'].includes(name))
      throw Error('Unexpected private OpenCode configuration');
    const info = await lstat(path.join(configDir, name));
    if (info.isSymbolicLink() || (name === 'node_modules' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1))
      throw Error('Unsafe private OpenCode dependency path');
  }
  for (const name of ['.opencode', '.claude', '.agents', '.codex'])
    if (await stat(path.join(base, 'home', name))) throw Error('Unexpected private home configuration');
  // A previously authenticated private runtime must never turn this anonymous
  // transport into an account-backed invocation.
  for (const name of ['auth.json', 'accounts.json'])
    if (await stat(path.join(base, 'data', 'opencode', name)))
      throw Error('Private runtime authentication is unsupported');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = await stat(path.join(base, 'data', 'opencode', 'chalko.db' + suffix));
    if (info && (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1))
      throw Error('Unsafe private session database');
  }
  const config = {
    permission: { '*': 'deny' },
    default_agent: 'chalko',
    agent: {
      chalko: { mode: 'primary', permission: { '*': 'deny' }, steps: 1 },
      title: { disable: true },
      summary: { disable: true },
    },
    enabled_providers: ['opencode'],
    plugin: [],
    mcp: {},
    instructions: [],
    lsp: false,
    formatter: false,
    snapshot: false,
    share: 'disabled',
    autoupdate: false,
    compaction: { auto: false, prune: false },
  };

  return { base, cwd: path.join(base, 'cwd'), env: isolatedEnvironment(base, env, config) };
}

export async function runOpenCode(
  options,
  {
    spawn = nodeSpawn,
    prepareLaunch = prepareProcessLaunch,
    inspectVersion = runCommand,
    terminateProcessTree: terminate = terminateProcessTree,
    env = process.env,
    now = Date.now,
    isolationRoot,
    relayUpstream,
    fetchApi,
    command: prefix,
    signal = processSignal(),
  } = {},
) {
  const empty = {
    text: '',
    usage: null,
    sessionId: options.sessionId ?? null,
    command: [],
    exitCode: null,
    providerInvoked: false,
    usageEvidence: {
      status: 'not_invoked',
      source: 'opencode-run-json',
      observedSteps: [],
      reason: 'provider_not_invoked',
    },
  };
  const blocked = reason => ({ ...empty, status: 'blocked', reason });
  if (signal?.aborted) return blocked('opencode_cancelled_before_dispatch');
  if (
    options.readOnly === false ||
    !['inline-review', 'edit-proposal'].includes(options.purpose) ||
    options.registeredProductChecks ||
    options.imageInputs !== undefined ||
    options.imagePaths !== undefined ||
    options.imageContent !== undefined ||
    options.imageReceipts !== undefined
  )
    return blocked('opencode_inline_only');
  if (options.maxTokens != null) return blocked('opencode_usage_accounting_unavailable');
  if (options.maxBudgetUsd !== undefined) return blocked('opencode_dollar_budget_unsupported');
  if (
    typeof options.root !== 'string' ||
    !path.isAbsolute(options.root) ||
    /[\x00-\x1f]/.test(options.root) ||
    typeof options.prompt !== 'string' ||
    !options.prompt.trim() ||
    Buffer.byteLength(options.prompt) > 128 * 1024 ||
    typeof options.model !== 'string' ||
    !MODEL.test(options.model)
  )
    return blocked('opencode_model_or_prompt_invalid');
  if (!OPENCODE_ANONYMOUS_MODELS.includes(options.model.slice('opencode/'.length)))
    return blocked('opencode_model_unsupported');
  if (options.sessionId !== undefined && !SESSION.test(options.sessionId)) return blocked('opencode_session_invalid');
  if (options.effort !== undefined) return blocked('opencode_variant_unqualified');
  const timeoutMs = options.timeoutMs ?? 180000,
    maxOutputBytes = options.maxOutputBytes ?? 2 * 1024 * 1024;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 3600000 ||
    !Number.isInteger(maxOutputBytes) ||
    maxOutputBytes < 1 ||
    maxOutputBytes > 16 * 1024 * 1024
  )
    return blocked('opencode_invalid_bounds');
  const deadline = Date.now() + timeoutMs;
  let isolation;
  if (!prefix) {
    try {
      prefix = [await resolveHostProgram('opencode', { cwd: options.root, env })];
    } catch {
      const appdata = env.APPDATA;
      if (process.platform !== 'win32' || !appdata || !path.isAbsolute(appdata)) return blocked('cli_not_found');
      const platform = 'opencode-windows-' + process.arch;
      for (const pkg of [platform + '-baseline', platform]) {
        try {
          prefix = [
            await resolveHostProgram(
              path.join(appdata, 'npm', 'node_modules', 'opencode-ai', 'node_modules', pkg, 'bin', 'opencode.exe'),
              { cwd: options.root, env },
            ),
          ];
          break;
        } catch {}
      }
      if (!prefix) return blocked('cli_not_found');
    }
  }
  try {
    isolation = await inspectOpenCodeIsolation({ root: options.root, isolationRoot, env });
  } catch {
    return blocked('opencode_isolation_unavailable');
  }
  const cwd = isolation.cwd;
  let version;
  try {
    version = await inspectVersion({
      command: [...prefix, '--version'],
      cwd,
      env: isolation.env,
      timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())),
      maxOutputBytes: 4096,
    });
  } catch {
    return blocked('opencode_version_unavailable');
  }
  if (version.status !== 'passed') return blocked('opencode_version_unavailable');
  if (version.output.trim() !== OPENCODE_VERSION) return blocked('opencode_version_unsupported');
  if (signal?.aborted) return blocked('opencode_cancelled_before_dispatch');
  if (Date.now() >= deadline) return blocked('timeout');
  const model = options.model,
    relayCallbacks = {};
  let relay;
  try {
    relay = await startOpenCodeRelay({
      model: model.slice('opencode/'.length),
      sessionId: options.sessionId,
      deadline,
      signal,
      upstream: relayUpstream,
      fetchApi,
      now,
      onSession: id => relayCallbacks.session(id),
      onObservation: value => relayCallbacks.observation(value),
    });
  } catch {
    return blocked('opencode_relay_unavailable');
  }
  const config = JSON.parse(isolation.env.OPENCODE_CONFIG_CONTENT);
  config.provider = {
    opencode: {
      whitelist: [model.slice('opencode/'.length)],
      options: { baseURL: relay.baseURL, headers: { 'x-chalko-invocation': relay.token } },
    },
  };
  isolation.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  const command = [
    ...prefix,
    '--pure',
    'run',
    '--format',
    'json',
    '--agent',
    'chalko',
    '--title',
    'CHALKO private task',
    '--model',
    model,
    ...(options.sessionId ? ['--session', options.sessionId] : []),
  ];
  let launch;
  try {
    launch = await prepareLaunch(command, { deadline, cwd, env: isolation.env });
  } catch {
    await relay.close();
    return { ...blocked('process_containment_unavailable'), command };
  }
  if (signal?.aborted) {
    await relay.close();
    return blocked('opencode_cancelled_before_dispatch');
  }
  try {
    return await new Promise(resolve => {
      let child,
        timer,
        forceTimer,
        finished = false,
        stopping = false,
        reason = null,
        providerInvoked = false,
        sessionId = options.sessionId ?? null,
        checkpoint = Promise.resolve(),
        unregister = () => {};
      let pending = '',
        bytes = 0,
        text = '',
        terminal = false,
        quotaEvidence = null;
      const decoder = new StringDecoder('utf8'),
        seen = new Set(),
        observedSteps = [];
      let checkpointFailed = false;
      // Precedence: a billing stop (set directly, never replaced) > integrity failures (session mismatch, tool use, invalid or late output,
      // checkpoint) > an authoritative rate limit > unclassified provider errors. A soft cause is an unclassified error event or relay
      // observation; it never replaces a rate limit, and a later rate limit replaces it. Before, an unclassified error arriving while the
      // process shut down after a 429 replaced both the reason and the evidence, so the Retry-After deadline was lost and the task blocked.
      let reasonSoft = false,
        terminationPromise = null;
      const stop = (cause, { soft = false } = {}) => {
        if (
          !reason ||
          (reason === 'opencode_rate_limit' && cause !== 'opencode_rate_limit' && !soft) ||
          (reasonSoft && cause === 'opencode_rate_limit')
        ) {
          reason = cause;
          reasonSoft = soft;
        }
        if (finished || stopping) return;
        stopping = true;
        terminationPromise = Promise.resolve()
          .then(() => terminate(child))
          .catch(() => null);
        forceTimer = setTimeout(() => {
          void finish(null, 'SIGKILL');
        }, 1500);
      };
      const session = id => {
        if (!SESSION.test(id)) throw Error('Invalid native session');
        if (sessionId && sessionId !== id) {
          stop('opencode_session_mismatch');
          throw Error('Native session mismatch');
        }
        sessionId = id;
        if (!seen.has(sessionId)) {
          seen.add(sessionId);
          const id = sessionId;
          checkpoint = checkpoint
            .then(async () => {
              if (!options.onSession) return;
              let callbackTimer;
              try {
                await Promise.race([
                  Promise.resolve().then(() => options.onSession(id)),
                  new Promise((_, reject) => {
                    callbackTimer = setTimeout(
                      () => reject(Error('checkpoint deadline')),
                      Math.min(5000, Math.max(1, deadline - Date.now())),
                    );
                  }),
                ]);
              } finally {
                clearTimeout(callbackTimer);
              }
            })
            .catch(() => {
              checkpointFailed = true;
              stop('checkpoint_failed');
            });
        }
        return checkpoint.then(() => {
          if (checkpointFailed) throw Error('Native checkpoint failed');
        });
      };
      relayCallbacks.session = session;
      // Evidence keeps the same precedence: billing is final, a rate limit keeps the latest deadline, an unclassified error never replaces
      // either.
      const record = classification => {
        if (classification.kind === 'billing') {
          quotaEvidence = classification;
          reason = classification.reason;
          reasonSoft = false;
          return;
        }
        if (quotaEvidence?.kind === 'billing') return;
        if (classification.kind === 'quota') {
          quotaEvidence =
            quotaEvidence?.kind === 'quota'
              ? { ...classification, retryAt: [quotaEvidence.retryAt, classification.retryAt].sort().at(-1) }
              : classification;
          return;
        }
        if (quotaEvidence?.kind !== 'quota') quotaEvidence = classification;
      };
      relayCallbacks.observation = value => {
        const classification = value.classification;
        if (terminal && classification.kind !== 'billing') {
          stop('opencode_output_after_terminal');
          return;
        }
        record(classification);
        stop(classification.reason, { soft: classification.kind === 'unknown' });
      };
      const event = value => {
        if (!object(value) || typeof value.type !== 'string' || !SESSION.test(value.sessionID)) {
          stop('opencode_invalid_output');
          return;
        }
        if (sessionId && sessionId !== value.sessionID) {
          stop('opencode_session_mismatch');
          return;
        }
        void session(value.sessionID).catch(() => {});
        if (terminal) {
          const classification = classifyOpenCodeError(value, now());
          if (classification.kind === 'billing') {
            quotaEvidence = classification;
            reason = classification.reason;
            stop(reason);
          } else stop('opencode_output_after_terminal');
          return;
        }
        if (value.type === 'error') {
          const classification = classifyOpenCodeError(value, now());
          record(classification);
          stop(classification.kind === 'quota' ? 'opencode_rate_limit' : classification.reason, {
            soft: classification.kind === 'unknown',
          });
          return;
        }
        if (value.type === 'tool_use') {
          stop('opencode_tools_unavailable');
          return;
        }
        if (value.type === 'text') {
          if (value.part?.type !== 'text' || typeof value.part.text !== 'string') {
            stop('opencode_invalid_output');
            return;
          }
          text += value.part.text;
          return;
        }
        if (value.type === 'step_start') {
          terminal = false;
          return;
        }
        if (value.type === 'step_finish') {
          if (value.part?.type !== 'step-finish' || typeof value.part.id !== 'string') {
            stop('opencode_invalid_output');
            return;
          }
          if (!observedSteps.some(step => step.id === value.part.id))
            observedSteps.push({
              id: value.part.id,
              reason: value.part.reason,
              tokens: object(value.part.tokens) ? value.part.tokens : null,
            });
          terminal = value.part.reason === 'stop';
          return;
        }
        if (!['step_start', 'reasoning'].includes(value.type)) stop('opencode_invalid_output');
      };
      const parse = line => {
        if (!line.trim()) return;
        try {
          event(JSON.parse(line));
        } catch {
          stop('opencode_invalid_output');
        }
      };
      const finish = async (exitCode, exitSignal) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(forceTimer);
        unregister();
        signal?.removeEventListener('abort', onAbort);
        pending += decoder.end();
        if (pending.trim()) parse(pending);
        await checkpoint;
        const settledTermination = terminationPromise ? await terminationPromise : null;
        const termination =
          (settledTermination && typeof settledTermination === 'object' ? settledTermination : null) ??
          (await terminationOutcome(child));
        if (Date.now() >= deadline || processLaunchTimedOut(child, exitCode, deadline)) reason = 'timeout';
        if (signal?.aborted) reason = 'opencode_interrupted';
        let status = 'blocked';
        if (reason === 'opencode_rate_limit' && quotaEvidence?.kind === 'quota') status = 'quota';
        else if (!reason && terminal && text.trim() && exitCode === 0 && !exitSignal) {
          if (
            relay.observations.length === 1 &&
            relay.observations.every(
              receipt =>
                receipt.providerInvoked === true &&
                receipt.sessionId === sessionId &&
                receipt.statusCode >= 200 &&
                receipt.statusCode < 300 &&
                receipt.responseComplete === true &&
                !receipt.classification,
            )
          )
            status = 'completed';
          else reason = 'opencode_upstream_unobserved';
        } else reason ??= exitCode !== 0 || exitSignal ? 'provider_failed' : 'incomplete_output';
        resolve({
          status,
          text,
          sessionId,
          usage: null,
          usageEvidence: {
            status: providerInvoked ? 'unknown' : 'not_invoked',
            source: 'opencode-run-json',
            terminalResultObserved: terminal,
            relayObservations: relay.observations,
            reason: providerInvoked ? 'opencode_auxiliary_and_failed_call_usage_unqualified' : 'provider_not_invoked',
            observedSteps,
          },
          providerInvoked,
          ...(reason ? { reason } : {}),
          ...(quotaEvidence
            ? { quotaEvidence, ...(status === 'quota' ? { retryAt: quotaEvidence.retryAt } : {}) }
            : {}),
          ...(termination ? { termination } : {}),
          command,
          exitCode: Number.isInteger(exitCode) ? exitCode : null,
          isolationDirectory: cwd,
        });
      };
      const onAbort = () => stop('opencode_interrupted');
      try {
        child = spawn(launch[0], launch.slice(1), {
          cwd,
          env: isolation.env,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        providerInvoked = true;
        unregister = registerManagedProcess(child, launch);
      } catch {
        reason = 'spawn_failed';
        void finish(null, null);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) stop('opencode_interrupted');
      timer = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()));
      child.once('error', error => {
        reason ??= error.code === 'ENOENT' ? 'cli_not_found' : 'spawn_failed';
        if (Number.isInteger(child.pid)) stop(reason);
        else {
          providerInvoked = false;
          void finish(null, null);
        }
      });
      child.once('close', (code, s) => {
        void finish(code, s);
      });
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) {
          stop('output_limit');
          return;
        }
        pending += decoder.write(chunk);
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      });
      child.stderr.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) stop('output_limit');
      });
      child.stdin.on('error', () => stop('opencode_prompt_delivery_failed'));
      child.stdin.end(options.prompt, error => {
        if (error) stop('opencode_prompt_delivery_failed');
      });
    });
  } finally {
    await relay.close();
  }
}
