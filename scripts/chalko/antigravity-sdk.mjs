import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  registerManagedProcess,
  terminateProcessTree,
  terminationOutcome,
  prepareProcessLaunch,
  processLaunchTimedOut,
} from './process.mjs';
import { inspectRepository } from '../../src/project/repository.mjs';
import { protectedValidationFiles } from '../../src/project/protection.mjs';
import { resolveHostProgram } from './host-program.mjs';
const bridge = fileURLToPath(new URL('../../adapters/antigravity/bridge.py', import.meta.url));
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'extra_high']);
const ENV_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];
function validate(o) {
  if (
    !o ||
    typeof o.root !== 'string' ||
    !path.isAbsolute(o.root) ||
    /[\0\r\n]/.test(o.root) ||
    typeof o.prompt !== 'string' ||
    !o.prompt.trim() ||
    Buffer.byteLength(o.prompt) > 128 * 1024
  )
    throw Error('options');
  if (o.readOnly !== undefined && typeof o.readOnly !== 'boolean') throw Error('readOnly');
  if (o.sessionId !== undefined && (typeof o.sessionId !== 'string' || !SESSION.test(o.sessionId)))
    throw Error('session');
  if (o.model !== undefined && (typeof o.model !== 'string' || !/^gemini-[a-z0-9._-]{1,100}$/i.test(o.model)))
    throw Error('model');
  if (o.effort !== undefined && (!EFFORTS.has(o.effort) || !o.model)) throw Error('effort');
  if (o.onSession !== undefined && typeof o.onSession !== 'function') throw Error('callback');
  if (o.timeoutMs !== undefined && (!Number.isFinite(o.timeoutMs) || o.timeoutMs < 1 || o.timeoutMs > 3600000))
    throw Error('timeout');
  if (
    o.maxOutputBytes !== undefined &&
    (!Number.isInteger(o.maxOutputBytes) || o.maxOutputBytes < 1024 || o.maxOutputBytes > 16 * 1024 * 1024)
  )
    throw Error('output');
  if (
    o.pythonExecutable !== undefined &&
    (typeof o.pythonExecutable !== 'string' ||
      !path.isAbsolute(o.pythonExecutable) ||
      /[\0\r\n]/.test(o.pythonExecutable))
  )
    throw Error('python');
  if (o.registeredProductChecks === true) throw Error('registered_checks');
  if (['imageInputs', 'imagePaths', 'imageContent', 'imageReceipts'].some(k => o[k] !== undefined))
    throw Error('visual');
  if (o.maxBudgetUsd !== undefined) throw Error('dollar_budget');
}
/** SDK is a Gemini API/Vertex adapter, separate from the native subscription CLI.
 * All builtins, external MCP, CLI plugins/hooks and shell tools are absent.
 * File tools use a host-derived manifest plus protected validator exclusion.
 */
export async function runAntigravitySdk(
  options,
  {
    spawn = nodeSpawn,
    discover = inspectRepository,
    protect = protectedValidationFiles,
    resolveProgram = resolveHostProgram,
    prepareLaunch = prepareProcessLaunch,
    signal: injectedSignal,
  } = {},
) {
  const signal = injectedSignal ?? options?.signal;
  const blocked = reason => ({
    status: 'blocked',
    text: '',
    usage: null,
    usageEvidence: { status: 'not_invoked', source: 'antigravity-sdk', terminalResultObserved: false, reason },
    sessionId: options?.sessionId ?? null,
    reason,
    providerInvoked: false,
    exitCode: null,
    command: [],
  });
  try {
    validate(options);
  } catch {
    return blocked('invalid_sdk_options');
  }
  if (signal?.aborted) return blocked('interrupted');
  const deadline = Date.now() + (options.timeoutMs ?? 180000),
    limit = options.maxOutputBytes ?? 1048576;
  let request;
  try {
    const manifest = await discover(options.root),
      protectedFiles = new Set(await protect(manifest));
    request = {
      root: manifest.root,
      prompt: options.prompt,
      readOnly: options.readOnly !== false,
      files: manifest.files,
      writableFiles: options.readOnly === false ? manifest.files.filter(p => !protectedFiles.has(p)) : [],
      sessionId: options.sessionId,
      model: options.model,
      effort: options.effort,
    };
    if (Buffer.byteLength(JSON.stringify(request)) > 2 * 1024 * 1024) throw Error('inputbudget');
  } catch {
    return blocked('sdk_scope_unavailable');
  }
  if (Date.now() >= deadline) return blocked('timeout');
  const selected = options.pythonExecutable ?? (process.platform === 'win32' ? 'py' : 'python3');
  let executable;
  try {
    executable = await resolveProgram(selected, { cwd: options.root });
  } catch {
    return blocked('sdk_python_unavailable');
  }
  const args = [...(selected === 'py' ? ['-3'] : []), '-I', bridge];
  const command = [executable, ...args];
  let launch;
  try {
    launch = await prepareLaunch(command, { deadline, cwd: request.root });
  } catch {
    return blocked(Date.now() >= deadline ? 'timeout' : 'sdk_process_containment_unavailable');
  }
  const env = Object.fromEntries(ENV_KEYS.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
  return new Promise(resolve => {
    let child,
      unregister = () => {},
      timer,
      forceTimer,
      done = false,
      stopping = false,
      bytes = 0,
      pending = '',
      result = null,
      providerInvoked = false,
      sessionId = options.sessionId ?? null,
      reason = null,
      terminalResultObserved = false;
    const decoder = new StringDecoder('utf8'),
      checkpoints = [];
    const onAbort = () => stop('interrupted');
    const finish = async exitCode => {
      if (done) return;
      if (processLaunchTimedOut(child, exitCode, deadline)) reason ??= 'timeout';
      done = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal?.removeEventListener('abort', onAbort);
      unregister();
      await Promise.allSettled(checkpoints);
      const termination = await terminationOutcome(child);
      if (signal?.aborted) reason = 'interrupted';
      if (reason || !result || exitCode !== 0) {
        const usage = result?.usage ?? null;
        const accountingComplete = usage?.accountingStatus === 'complete' || Number.isSafeInteger(usage?.total_tokens);
        const usageEvidence = {
          status: providerInvoked ? (accountingComplete ? 'complete' : 'unknown') : 'not_invoked',
          terminalResultObserved,
          source: 'antigravity-sdk',
          reason: accountingComplete
            ? null
            : !providerInvoked
              ? (reason ?? 'provider_not_invoked')
              : 'terminal_usage_missing',
        };
        return resolve({
          ...blocked(reason ?? 'sdk_provider_failed'),
          sessionId,
          command,
          exitCode,
          usage,
          usageEvidence,
          providerInvoked,
          ...(termination ? { termination } : {}),
        });
      }
      const valid =
        ['completed', 'quota', 'blocked'].includes(result.status) &&
        typeof (result.text ?? '') === 'string' &&
        (result.status === 'blocked' || sessionId !== null);
      if (!valid)
        return resolve({
          ...blocked('invalid_sdk_output'),
          sessionId,
          command,
          exitCode,
          providerInvoked,
          ...(termination ? { termination } : {}),
        });
      const accountingComplete =
        result.usage?.accountingStatus === 'complete' || Number.isSafeInteger(result.usage?.total_tokens);
      const usageEvidence = {
        status: providerInvoked ? (accountingComplete ? 'complete' : 'unknown') : 'not_invoked',
        terminalResultObserved,
        source: 'antigravity-sdk',
        reason: accountingComplete
          ? null
          : !providerInvoked
            ? (result.reason ?? 'provider_not_invoked')
            : terminalResultObserved
              ? 'terminal_usage_invalid_or_missing'
              : 'terminal_usage_missing',
      };
      resolve({
        ...result,
        providerInvoked,
        sessionId,
        command,
        exitCode,
        text: result.text ?? '',
        usageEvidence,
        ...(termination ? { termination } : {}),
      });
    };
    const stop = why => {
      reason ??= why;
      if (stopping || done) return;
      stopping = true;
      void terminateProcessTree(child).catch(() => {});
      forceTimer = setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        void finish(null);
      }, 1100);
    };
    const event = value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('event');
      if (value.sessionId !== undefined) {
        if (
          typeof value.sessionId !== 'string' ||
          !SESSION.test(value.sessionId) ||
          (sessionId && sessionId !== value.sessionId)
        )
          throw Error('session');
        const fresh = sessionId !== value.sessionId;
        sessionId = value.sessionId;
        if (fresh && options.onSession) {
          let checkpointTimer;
          const pendingCheckpoint = new Promise((resolveCheckpoint, rejectCheckpoint) => {
            checkpointTimer = setTimeout(
              () => rejectCheckpoint(Error('checkpoint')),
              Math.min(5000, Math.max(1, deadline - Date.now())),
            );
            Promise.resolve()
              .then(() => options.onSession(sessionId))
              .then(resolveCheckpoint, rejectCheckpoint);
          })
            .catch(() => {
              reason = 'checkpoint_failed';
              stop(reason);
            })
            .finally(() => clearTimeout(checkpointTimer));
          checkpoints.push(pendingCheckpoint);
        }
      }
      if (value.event === 'invocation') {
        providerInvoked = true;
        return;
      }
      if (value.event === 'result') {
        if (result) throw Error('duplicate');
        terminalResultObserved = true;
        result = value;
        if (
          ['antigravity_sdk_version_unsupported', 'antigravity_sdk_not_installed', 'invalid_sdk_request'].includes(
            value.reason,
          )
        )
          providerInvoked = false;
      } else if (value.event !== 'session') throw Error('unknown_event');
    };
    const lines = chunk => {
      if (done || stopping) return;
      bytes += chunk.length;
      if (bytes > limit) {
        stop('output_budget');
        return;
      }
      pending += decoder.write(chunk);
      let index;
      while ((index = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (line.trim())
          try {
            event(JSON.parse(line));
          } catch {
            stop('invalid_sdk_output');
            return;
          }
      }
    };
    try {
      child = spawn(launch[0], launch.slice(1), {
        cwd: request.root,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      providerInvoked = true; // Once a child exists, unknown execution is conservatively charged.
      unregister = registerManagedProcess(child, launch);
      timer = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) stop('interrupted');
      child.stdout.on('data', lines);
      child.stderr.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) stop('output_budget');
      }); // Never expose provider stderr/credentials.
      child.once('error', () => {
        providerInvoked = false;
        reason = 'sdk_runtime_unavailable';
        void finish(null);
      });
      child.once('close', code => {
        pending += decoder.end();
        if (pending.trim() && !stopping)
          try {
            event(JSON.parse(pending));
          } catch {
            reason = 'invalid_sdk_output';
          }
        void finish(code);
      });
      child.stdin.on('error', () => stop('sdk_input_failed'));
      child.stdin.end(JSON.stringify(request));
    } catch {
      reason = 'sdk_runtime_unavailable';
      void finish(null);
    }
  });
}
