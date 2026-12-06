import path from 'node:path';
import { spawn as nativeSpawn } from 'node:child_process';
import { mkdir, writeFile, readFile, lstat, readdir, realpath } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { realPathOfNearest } from './real-path.mjs';
import { StringDecoder } from 'node:string_decoder';
import {
  runCommand,
  prepareProcessLaunch,
  registerManagedProcess,
  terminateProcessTree,
  terminationOutcome,
  validationEnvironment,
  processSignal,
} from './process.mjs';

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ANTIGRAVITY_ACP_VERSIONS = Object.freeze(['1.5.3']);
export const ANTIGRAVITY_ACP_PROFILE =
  '---\nname: chalko-tool-free-reviewer\ndescription: Reviews only text supplied by the client.\nmainAgent: true\nsubagent: false\ntools: []\ncommandExecutionPolicy: off\ninheritMcp: false\ninheritCustomizations: false\n---\nReview only text supplied by the client. Do not use tools or delegate. Return review findings and proposals as plain text.\n';
const settings = {
  toolPermission: 'strict',
  disableSlashCommands: true,
  permissions: {
    deny: ['read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)'],
  },
};
// Native seeds manifest enablement once; persist an explicit private swarm opt-out.
const privateConfig = JSON.stringify({ plugins: { swarm: { enabled: false } } }, null, 2);
const own = (o, k) => Object.hasOwn(o, k);
const boundedText = (v, n = 128) => typeof v === 'string' && v.length > 0 && v.length <= n;
const count = v => Number.isSafeInteger(v) && v >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\0\r\n]/.test(value);
function valid(o) {
  return (
    absolute(o?.root) &&
    typeof o.prompt === 'string' &&
    !!o.prompt.trim() &&
    Buffer.byteLength(o.prompt) <= 128 * 1024 &&
    ['inline-review', 'edit-proposal'].includes(o.purpose) &&
    (o.readOnly === undefined || o.readOnly === true) &&
    (o.sessionId === undefined || SESSION.test(o.sessionId)) &&
    typeof o.model === 'string' &&
    /^[a-z0-9][a-z0-9._-]{1,127}$/.test(o.model) &&
    o.effort === undefined &&
    (o.timeoutMs === undefined || (Number.isSafeInteger(o.timeoutMs) && o.timeoutMs > 0 && o.timeoutMs <= 3600000)) &&
    (o.maxOutputBytes === undefined ||
      (Number.isSafeInteger(o.maxOutputBytes) && o.maxOutputBytes >= 1024 && o.maxOutputBytes <= 16 * 1024 * 1024)) &&
    (o.isolationRoot === undefined || absolute(o.isolationRoot)) &&
    (o.onSession === undefined || typeof o.onSession === 'function') &&
    (o.executable === undefined || absolute(o.executable)) &&
    (o.maxTokens === undefined || o.maxTokens === null) &&
    o.maxBudgetUsd === undefined &&
    (o.registeredProductChecks === undefined || o.registeredProductChecks === false) &&
    ['imageInputs', 'imagePaths', 'imageContent', 'imageReceipts'].every(key => o[key] === undefined)
  );
}

async function stat(file) {
  try {
    return await lstat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
async function checkedDirectory(directory) {
  const target = path.resolve(directory);
  let cursor = path.parse(target).root;
  for (const segment of path.relative(cursor, target).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    let info = await stat(cursor);
    if (!info) {
      try {
        await mkdir(cursor, { mode: 0o700 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      info = await lstat(cursor);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Unsafe private directory');
  }
}
async function privateFile(file, content, { create = true } = {}) {
  let info = await stat(file);
  if (!info && create) {
    try {
      await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    info = await stat(file);
  }
  if (
    !info ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 16384 ||
    (await readFile(file, 'utf8')) !== content
  )
    throw Error('Private profile or session identity changed');
}

async function inspectPrivateTree(base) {
  let entries = 0;
  const walk = async (directory, depth) => {
    if (depth > 32) throw Error('Private tree depth bound');
    for (const name of await readdir(directory)) {
      if (++entries > 10000) throw Error('Private tree entry bound');
      const target = path.join(directory, name),
        info = await lstat(target);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink !== 1))
        throw Error('Unsafe private runtime entry');
      if (info.isDirectory()) await walk(target, depth + 1);
    }
  };
  await walk(base, 0);
}
async function allowedDirectory(directory, allowed) {
  for (const name of await readdir(directory))
    if (!allowed.includes(name)) throw Error('Unexpected private customization');
}
async function inspectCustomizationPaths(base) {
  await allowedDirectory(path.join(base, 'workspace'), ['.agents']);
  await allowedDirectory(path.join(base, 'workspace/.agents'), ['agents', 'mcp_config.json', 'hooks.json']);
  await allowedDirectory(path.join(base, 'workspace/.agents/agents'), ['chalko-tool-free-reviewer.md']);
  await allowedDirectory(path.join(base, 'home'), ['.gemini']);
  await allowedDirectory(path.join(base, 'home/.gemini'), ['config', 'antigravity-cli']);
  await allowedDirectory(path.join(base, 'home/.gemini/config'), ['config.json', 'hooks.json', 'mcp_config.json']);
  await allowedDirectory(path.join(base, 'home/.gemini/antigravity-cli'), ['settings.json']);
  await allowedDirectory(path.join(base, 'gemini'), ['config', 'antigravity-cli']);
  await allowedDirectory(path.join(base, 'gemini/config'), [
    'config.json',
    'hooks.json',
    'mcp_config.json',
    '.migrated',
    'projects',
  ]);
  // A generated project cache may not become an additional customization tree.
  const projects = await stat(path.join(base, 'gemini/config/projects'));
  if (projects) {
    if (!projects.isDirectory() || (await readdir(path.join(base, 'gemini/config/projects'))).length)
      throw Error('Unexpected private project configuration');
  }
  for (let ancestor = base; ; ancestor = path.dirname(ancestor)) {
    for (const name of ['.git', '.agents', '.agent', '_agents', '_agent', 'AGENTS.md', 'GEMINI.md'])
      if (await stat(path.join(ancestor, name))) throw Error('Inherited project configuration');
    if (ancestor === path.dirname(ancestor)) break;
  }
}
// Only the public v1 display updates used here are supported. Capability-gated
// notices/compaction and unknown extensions fail closed; none execute actions.
// https://agentclientprotocol.com/protocol/v1/schema
function displayUpdate(update, stage) {
  if (!['load', 'model', 'checkpoint', 'prompt', 'closing'].includes(stage)) return false;
  switch (update.sessionUpdate) {
    case 'available_commands_update':
      return (
        Array.isArray(update.availableCommands) &&
        update.availableCommands.length <= 200 &&
        update.availableCommands.every(
          c =>
            object(c) &&
            boundedText(c.name) &&
            typeof c.description === 'string' &&
            c.description.length <= 8192 &&
            (!c.input || (object(c.input) && typeof c.input.hint === 'string')),
        )
      );
    case 'current_mode_update':
      return ['default', 'plan'].includes(update.currentModeId);
    case 'plan':
      return (
        Array.isArray(update.entries) &&
        update.entries.length <= 256 &&
        update.entries.every(
          e =>
            object(e) &&
            boundedText(e.content, 65536) &&
            ['high', 'medium', 'low'].includes(e.priority) &&
            ['pending', 'in_progress', 'completed'].includes(e.status),
        )
      );
    case 'config_option_update':
      return (
        Array.isArray(update.configOptions) &&
        update.configOptions.length <= 50 &&
        update.configOptions.every(
          c =>
            object(c) &&
            boundedText(c.id) &&
            boundedText(c.name) &&
            ((c.type === 'boolean' && typeof c.currentValue === 'boolean') ||
              (c.type === 'select' &&
                typeof c.currentValue === 'string' &&
                Array.isArray(c.options) &&
                c.options.length <= 200 &&
                c.options.every(o => object(o) && boundedText(o.value) && boundedText(o.name)))),
        )
      );
    case 'session_info_update':
      return (
        (own(update, 'title') || own(update, 'updatedAt')) &&
        (!own(update, 'title') || update.title === null || boundedText(update.title, 4096)) &&
        (!own(update, 'updatedAt') || update.updatedAt === null || boundedText(update.updatedAt))
      );
    case 'usage_update':
      return (
        count(update.used) &&
        count(update.size) &&
        (update.cost == null ||
          (object(update.cost) &&
            Number.isFinite(update.cost.amount) &&
            update.cost.amount >= 0 &&
            boundedText(update.cost.currency, 32)))
      );
    default:
      return false;
  }
}

/** Isolated, read-only ACP protocol implementation. Subscription authentication is
 * vendor-native OS keyring access under the current SID only; no key/config env,
 * original HOME fallback, credential reads, login, retry or settings mutation.
 * `tools: []` still leaves vendor send_message available. Every observed tool or
 * permission request is blocked. The private global MCP file MUST be empty:
 * native 1.5.3 starts it even with inheritMcp:false and include-defaults:false.
 * No quota principal binding is claimed by this client. Generic RPC errors cannot
 * yield a reset deadline, and missing native token counters stay unknown.
 * https://antigravity.google/docs/cli/acp/
 * https://antigravity.google/docs/build-plugins
 */
export async function runAntigravityAcp(
  options,
  {
    spawn = nativeSpawn,
    execute = runCommand,
    prepareLaunch = prepareProcessLaunch,
    registerManagedProcess: register = registerManagedProcess,
    terminateProcessTree: terminate = terminateProcessTree,
    signal = processSignal(),
    deadline: callerDeadline,
  } = {},
) {
  let sessionId = options?.sessionId ?? null,
    providerInvoked = false,
    temp,
    command = [],
    child,
    unregister = () => {},
    result,
    cleanupFailed = false,
    termination = null;
  const blocked = reason => ({
    status: 'blocked',
    reason,
    text: '',
    usage: null,
    sessionId,
    providerInvoked,
    command: [],
    exitCode: null,
  });
  if (!valid(options)) return blocked('unsupported_antigravity_request');
  if (signal?.aborted) return blocked('interrupted');
  const deadline = Math.min(Date.now() + (options.timeoutMs ?? 180000), callerDeadline ?? Infinity),
    limit = options.maxOutputBytes ?? 1048576;
  const installed =
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : path.join(homedir(), '.local', 'bin', 'agy');
  const executable = options.executable ?? installed;
  try {
    const canonical = await realpath(options.root),
      rootHash = createHash('sha256').update(canonical).digest('hex');
    // The default runtime lives under the real system temp folder (on macOS /var is a link to /private/var). A requested
    // path is used as given, so the directory checks still refuse a linked ancestor, but the overlap and repository tests
    // use its real path: an alias of the repository (8.3 short name or linked folder) cannot pass as disjoint.
    temp = path.resolve(
      options.isolationRoot ?? path.join(await realpath(tmpdir()), 'chalko-antigravity', rootHash.slice(0, 32)),
    );
    const real = await realPathOfNearest(temp);
    const contains = (a, b) => {
      const r = path.relative(a, b);
      return !path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep);
    };
    if (contains(canonical, real) || contains(real, canonical)) throw Error('Runtime overlaps repository');
    await checkedDirectory(temp);
    for (const start of new Set([temp, real]))
      for (let ancestor = start; ; ancestor = path.dirname(ancestor)) {
        if (await stat(path.join(ancestor, '.git'))) throw Error('Private runtime is inside a repository');
        if (ancestor === path.dirname(ancestor)) break;
      }
    const contract =
      JSON.stringify({
        schema: 2,
        rootHash,
        profileHash: createHash('sha256')
          .update(ANTIGRAVITY_ACP_PROFILE + JSON.stringify(settings) + privateConfig)
          .digest('hex'),
      }) + '\n';
    await privateFile(path.join(temp, 'profile-contract.json'), contract, { create: options.sessionId === undefined });
    await checkedDirectory(path.join(temp, 'sessions'));
    const ticket = () => path.join(temp, 'sessions', sessionId + '.json');
    if (options.sessionId)
      await privateFile(ticket(), JSON.stringify({ schema: 1, rootHash, sessionId }) + '\n', { create: false });
    const workspace = path.join(temp, 'workspace'),
      gemini = path.join(temp, 'gemini'),
      home = path.join(temp, 'home'),
      runtime = path.join(temp, 'runtime');
    const env = validationEnvironment();
    for (const key of Object.keys(env))
      if (
        ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'].includes(
          key.toUpperCase(),
        )
      )
        delete env[key];
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(runtime, 'roaming'),
      LOCALAPPDATA: path.join(runtime, 'local'),
      TEMP: path.join(runtime, 'temp'),
      TMP: path.join(runtime, 'temp'),
      TMPDIR: path.join(runtime, 'temp'),
    });
    if (process.platform === 'win32')
      Object.assign(env, { HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2) });
    const files = {
      'workspace/.agents/agents/chalko-tool-free-reviewer.md': ANTIGRAVITY_ACP_PROFILE,
      'workspace/.agents/mcp_config.json': '{"mcpServers":{}}\n',
      'workspace/.agents/hooks.json': '{}\n',
      'gemini/config/mcp_config.json': '{"mcpServers":{}}\n',
      'gemini/config/hooks.json': '{}\n',
      'home/.gemini/config/mcp_config.json': '{"mcpServers":{}}\n',
      'home/.gemini/config/hooks.json': '{}\n',
      'gemini/config/config.json': privateConfig,
      'home/.gemini/config/config.json': privateConfig,
      'gemini/antigravity-cli/settings.json': '{}\n',
      'gemini/antigravity-cli/antigravity-cli/settings.json': '{}\n',
      'home/.gemini/antigravity-cli/settings.json': '{}\n',
      'settings.json': JSON.stringify(settings) + '\n',
    };
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(temp, relative);
      await checkedDirectory(path.dirname(target));
      await privateFile(target, content);
    }
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'TEMP']) await checkedDirectory(env[key]);
    await inspectPrivateTree(temp);
    await inspectCustomizationPaths(temp);
    if (signal?.aborted) return blocked('interrupted');
    if (Date.now() >= deadline) return blocked('timeout');
    const version = await execute({
      command: [executable, '--version'],
      cwd: workspace,
      env,
      timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())),
      maxOutputBytes: 4096,
    });
    if (version.status !== 'passed' || !ANTIGRAVITY_ACP_VERSIONS.includes(version.output.trim()))
      return blocked('antigravity_acp_version_unqualified');
    if (signal?.aborted) return blocked('interrupted');
    // Native startup eagerly loads private-global MCP. Refuse changed inputs or
    // any plugin folder rather than trusting inheritance flags to suppress them.
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(temp, relative),
        stat = await lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || (await readFile(target, 'utf8')) !== content)
        throw Error('Private profile changed');
    }
    await inspectPrivateTree(temp);
    await inspectCustomizationPaths(temp);
    command = [
      executable,
      '--settings',
      path.join(temp, 'settings.json'),
      'acp',
      '--stdio',
      '--gemini-dir',
      gemini,
      '--app-data-dir',
      'antigravity-cli',
      '--cli_dir_name',
      'antigravity-cli',
      '--include-default-customizations=false',
      '--agent',
      'chalko-tool-free-reviewer',
      '--sandbox',
      '--disable-telemetry',
    ];
    if (Date.now() >= deadline) return blocked('timeout');
    const launch = await prepareLaunch(command, { deadline, cwd: workspace, env });
    if (signal?.aborted) return blocked('interrupted');
    if (Date.now() >= deadline) return blocked('timeout');
    result = await new Promise(resolve => {
      let done = false,
        stage = 'initialize',
        pending = '',
        bytes = 0,
        text = '',
        timer,
        closeTimer,
        candidate = null;
      const decoder = new StringDecoder('utf8');
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(closeTimer);
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const fail = reason => finish(blocked(reason));
      const abort = () => fail('interrupted');
      const send = (id, method, params) => {
        if (done) return;
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      };
      const selected = async () => {
        let checkpointTimer;
        try {
          await privateFile(ticket(), JSON.stringify({ schema: 1, rootHash, sessionId }) + '\n');
          if (options.onSession)
            await Promise.race([
              options.onSession(sessionId),
              new Promise((_, reject) => {
                checkpointTimer = setTimeout(
                  () => reject(Error('checkpoint timeout')),
                  Math.min(5000, Math.max(1, deadline - Date.now())),
                );
              }),
            ]);
        } catch {
          return fail('checkpoint_failed');
        } finally {
          clearTimeout(checkpointTimer);
        }
        if (done) return;
        if (signal?.aborted) return abort();
        if (Date.now() >= deadline) return fail('timeout');
        stage = 'prompt';
        providerInvoked = true;
        send(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: options.prompt }] });
      };
      const event = value => {
        if (!object(value) || value.jsonrpc !== '2.0') return fail('antigravity_invalid_output');
        if (own(value, 'method')) {
          if (typeof value.method !== 'string' || own(value, 'result') || own(value, 'error'))
            return fail('antigravity_invalid_output');
          if (own(value, 'id')) return fail('antigravity_unexpected_server_request');
          if (value.method !== 'session/update') return fail('antigravity_unexpected_notification');
          if (!object(value.params) || value.params.sessionId !== sessionId)
            return fail('antigravity_session_mismatch');
          const update = value.params.update;
          if (!object(update) || typeof update.sessionUpdate !== 'string') return fail('antigravity_invalid_update');
          if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
            if (stage !== 'load') return fail('antigravity_tool_attempt');
            if (
              !boundedText(update.toolCallId, 256) ||
              (update.sessionUpdate === 'tool_call' && !boundedText(update.title, 4096))
            )
              return fail('antigravity_invalid_update');
            return; // Exact-session history is data, never a current tool execution.
          }
          if (['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk'].includes(update.sessionUpdate)) {
            if (
              !['load', 'prompt'].includes(stage) ||
              update.content?.type !== 'text' ||
              typeof update.content.text !== 'string'
            )
              return fail('antigravity_invalid_update');
            if (stage === 'prompt' && update.sessionUpdate === 'agent_message_chunk') text += update.content.text;
            return;
          }
          if (!displayUpdate(update, stage)) return fail('antigravity_invalid_update');
          return;
        }
        const expected = { initialize: 1, session: 2, load: 2, model: 3, prompt: 4 }[stage];
        if (
          !Number.isSafeInteger(expected) ||
          value.id !== expected ||
          !own(value, 'result') ||
          own(value, 'error') ||
          own(value, 'params') ||
          !object(value.result)
        )
          return fail('antigravity_native_rpc_error');
        if (stage === 'initialize') {
          if (value.result.protocolVersion !== 1 || !ANTIGRAVITY_ACP_VERSIONS.includes(value.result.agentInfo?.version))
            return fail('antigravity_acp_version_unqualified');
          if (options.sessionId) {
            if (value.result.agentCapabilities?.loadSession !== true) return fail('antigravity_resume_unsupported');
            stage = 'load';
            send(2, 'session/load', { sessionId, cwd: workspace, mcpServers: [] });
          } else {
            stage = 'session';
            send(2, 'session/new', { cwd: workspace, mcpServers: [] });
          }
        } else if (stage === 'session' || stage === 'load') {
          const r = value.result;
          if (stage === 'session') {
            if (!SESSION.test(r.sessionId ?? '')) return fail('antigravity_invalid_session');
            sessionId = r.sessionId;
          } else if (r.sessionId !== undefined && r.sessionId !== sessionId)
            return fail('antigravity_session_mismatch');
          if (
            !Array.isArray(r.models?.availableModels) ||
            !r.models.availableModels.some(m => m.modelId === options.model)
          )
            return fail('antigravity_model_unavailable');
          stage = 'model';
          send(3, 'session/set_model', { sessionId, modelId: options.model });
        } else if (stage === 'model') {
          stage = 'checkpoint';
          void selected();
        } else if (stage === 'prompt') {
          if (value.result.stopReason !== 'end_turn' || !text.trim()) return fail('antigravity_incomplete_turn');
          candidate = {
            status: 'completed',
            reason: null,
            text,
            usage: null,
            sessionId,
            providerInvoked,
            command: [],
            exitCode: null,
            model: options.model,
            usageScope: 'unknown',
            quotaRecoveryVerified: false,
          };
          stage = 'closing';
          child.stdin.end();
          closeTimer = setTimeout(
            () => fail('antigravity_shutdown_failed'),
            Math.min(5000, Math.max(1, deadline - Date.now())),
          );
        }
      };
      try {
        child = spawn(launch[0], launch.slice(1), {
          cwd: workspace,
          env,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        unregister = register(child, launch);
      } catch {
        return fail('antigravity_spawn_failed');
      }
      timer = setTimeout(() => fail('timeout'), Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', abort, { once: true });
      child.once('error', () => fail('antigravity_spawn_failed'));
      child.once('close', (code, closedSignal) => {
        if (done) return;
        pending += decoder.end();
        if (pending.trim())
          try {
            event(JSON.parse(pending));
          } catch {
            return fail('antigravity_invalid_output');
          }
        if (done) return;
        if (signal?.aborted) return abort();
        if (Date.now() >= deadline) return fail('timeout');
        if (candidate) {
          if (code !== 0 || closedSignal || child.signalCode) return fail('antigravity_shutdown_failed');
          finish({ ...candidate, exitCode: 0 });
        } else fail('antigravity_incomplete_output');
      });
      child.stdin.on('error', () => fail('antigravity_input_failed'));
      child.stderr.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) fail('output_budget');
      });
      child.stdout.on('data', chunk => {
        if (done) return;
        bytes += chunk.length;
        if (bytes > limit) return fail('output_budget');
        pending += decoder.write(chunk);
        let n;
        while (!done && (n = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, n);
          pending = pending.slice(n + 1);
          if (!line.trim()) continue;
          try {
            event(JSON.parse(line));
          } catch {
            return fail('antigravity_invalid_output');
          }
        }
      });
      send(1, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'chalko_review', version: '1.0.0' },
        clientCapabilities: {
          auth: { terminal: false },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
    });
  } catch {
    result = blocked(Date.now() >= deadline ? 'timeout' : 'antigravity_runtime_unavailable');
  } finally {
    if (child) {
      let cleanupTimer;
      try {
        try {
          child.stdin.end();
        } catch {}
        const settled = await Promise.race([
          Promise.resolve().then(() => terminate(child)),
          new Promise((_, reject) => {
            cleanupTimer = setTimeout(() => reject(Error('cleanup timeout')), 1100);
          }),
        ]);
        termination = (settled && typeof settled === 'object' ? settled : null) ?? (await terminationOutcome(child));
      } catch {
        cleanupFailed = true;
        try {
          child.kill(process.platform === 'win32' ? 'SIGKILL' : 'SIGINT');
        } catch {}
      } finally {
        clearTimeout(cleanupTimer);
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          cleanupFailed = true;
        } finally {
          try {
            unregister();
          } catch {
            cleanupFailed = true;
          }
        }
      }
    }
  }
  if (signal?.aborted) return { ...blocked('interrupted'), ...(termination ? { termination } : {}) };
  if (Date.now() >= deadline) return { ...blocked('timeout'), ...(termination ? { termination } : {}) };
  if (cleanupFailed) return { ...blocked('antigravity_cleanup_failed'), ...(termination ? { termination } : {}) };
  return termination && result && typeof result === 'object' ? { ...result, termination } : result;
}
