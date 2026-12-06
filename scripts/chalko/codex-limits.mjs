import { spawn as nativeSpawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { registerManagedProcess, terminateProcessTree, prepareProcessLaunch } from './process.mjs';
import { classifyCodexRateLimits } from './quota.mjs';
import { resolveHostProgram } from './host-program.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null);
const number = value => (Number.isSafeInteger(value) ? value : null);
const boolean = value => (typeof value === 'boolean' ? value : null);
function isolation(args) {
  if (!Array.isArray(args) || args.length > 220) return false;
  const disabled = new Set();
  let web = false;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (typeof value !== 'string' || value.length > 1024 || /[\0\r\n]/.test(value)) return false;
    if (flag === '--disable' && ['plugins', 'apps', 'hooks'].includes(value)) disabled.add(value);
    else if (['--config', '-c'].includes(flag) && value === 'web_search="disabled"') web = true;
    else if (['--config', '-c'].includes(flag) && /^mcp_servers\.[a-z0-9_-]{1,128}\.enabled=false$/i.test(value)) {
    } else return false;
  }
  return web && ['plugins', 'apps', 'hooks'].every(name => disabled.has(name));
}
function sanitize(raw) {
  if (!object(raw) || !object(raw.rateLimits)) return null;
  const window = value =>
    object(value)
      ? {
          usedPercent: number(value.usedPercent),
          resetsAt: number(value.resetsAt),
          windowDurationMins: number(value.windowDurationMins),
        }
      : null;
  const bucket = value =>
    object(value)
      ? {
          limitId: text(value.limitId),
          normalModelSlug: text(value.normalModelSlug),
          primary: window(value.primary),
          secondary: window(value.secondary),
          rateLimitReachedType: text(value.rateLimitReachedType),
          spendControlReached: boolean(value.spendControlReached),
          credits: object(value.credits)
            ? { hasCredits: boolean(value.credits.hasCredits), unlimited: boolean(value.credits.unlimited) }
            : null,
        }
      : null;
  let rateLimitsByLimitId = null;
  if (raw.rateLimitsByLimitId !== null && raw.rateLimitsByLimitId !== undefined) {
    if (!object(raw.rateLimitsByLimitId) || Object.keys(raw.rateLimitsByLimitId).length > 100) return null;
    const entries = Object.entries(raw.rateLimitsByLimitId);
    if (entries.some(([id, value]) => !text(id) || !object(value))) return null;
    rateLimitsByLimitId = Object.fromEntries(entries.map(([id, value]) => [id, bucket(value)]));
  }
  return {
    ordinaryUsageAllowed: boolean(raw.ordinaryUsageAllowed),
    rateLimits: bucket(raw.rateLimits),
    rateLimitsByLimitId,
  };
}

/** Read account/rateLimits/read only. The caller must supply previously verified
 * CLI isolation args including every effective MCP server disable. No model turn,
 * login, purchase, reset-credit consume, Luna fallback or notification is sent.
 * https://learn.chatgpt.com/docs/app-server (installed schema: 0.163.0-alpha.11)
 */
export async function probeCodexLimits(
  { root, isolationArgs, model, limitId, timeoutMs = 10000, maxOutputBytes = 262144 } = {},
  { spawn = nativeSpawn, resolveProgram = resolveHostProgram, prepareLaunch = prepareProcessLaunch } = {},
) {
  const unavailable = reason => ({
    status: 'unavailable',
    reason,
    classification: { kind: 'unknown', reason, source: 'codex_app_server', retryAt: null },
  });
  if (
    typeof root !== 'string' ||
    !isAbsolute(root) ||
    /[\0\r\n]/.test(root) ||
    !isolation(isolationArgs) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30000 ||
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 1024 ||
    maxOutputBytes > 1048576 ||
    (model !== undefined && !text(model)) ||
    (limitId !== undefined && !text(limitId))
  )
    return unavailable('invalid_options');
  const deadline = Date.now() + timeoutMs;
  let executable;
  try {
    executable = await resolveProgram('codex', { cwd: root });
  } catch {
    return unavailable('cli_not_found');
  }
  let launch;
  try {
    launch = await prepareLaunch([executable, ...isolationArgs, 'app-server', '--stdio'], { cwd: root, deadline });
  } catch {
    return unavailable(Date.now() >= deadline ? 'timeout' : 'process_containment_unavailable');
  }
  return new Promise(resolve => {
    let child,
      timer,
      done = false,
      bytes = 0,
      pending = '',
      stage = 'initialize',
      version = null,
      unregister = () => {};
    const decoder = new StringDecoder('utf8');
    const finish = async value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      try {
        child?.stdin.end();
      } catch {}
      await terminateProcessTree(child);
      resolve(value);
    };
    const send = value => {
      if (!done) child.stdin.write(JSON.stringify(value) + '\n');
    };
    const event = value => {
      if (!object(value)) return void finish(unavailable('invalid_output'));
      if (value.method && value.id !== undefined) return void finish(unavailable('unexpected_server_request'));
      if (value.id === 1 && stage === 'initialize') {
        if (value.error || !object(value.result)) return void finish(unavailable('native_rpc_error'));
        version =
          typeof value.result.userAgent === 'string'
            ? (value.result.userAgent.match(/\b\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?/i)?.[0] ?? null)
            : null;
        stage = 'limits';
        send({ method: 'initialized' });
        send({
          id: 2,
          method: 'account/rateLimits/read',
          params: { excludeResetCreditDetails: true, supportsLunaReserve: false },
        });
        return;
      }
      if (value.id === 2 && stage === 'limits') {
        if (value.error) return void finish(unavailable('native_rpc_error'));
        const snapshot = sanitize(value.result);
        if (!snapshot) return void finish(unavailable('invalid_output'));
        void finish({
          status: 'read',
          contract: { transport: 'app-server', version },
          classification: classifyCodexRateLimits(snapshot, { model, limitId }),
          snapshot,
        });
      }
    };
    try {
      child = spawn(launch[0], launch.slice(1), {
        cwd: root,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      unregister = registerManagedProcess(child, launch);
    } catch (error) {
      void finish(unavailable(error?.code === 'ENOENT' ? 'cli_not_found' : 'spawn_failed'));
      return;
    }
    timer = setTimeout(() => void finish(unavailable('timeout')), Math.max(1, deadline - Date.now()));
    child.on('error', error => void finish(unavailable(error?.code === 'ENOENT' ? 'cli_not_found' : 'spawn_failed')));
    child.on('close', () => {
      if (!done) void finish(unavailable('incomplete_output'));
    });
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        void finish(unavailable('output_limit'));
        return;
      }
      pending += decoder.write(chunk);
      let newline;
      while (!done && (newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          event(JSON.parse(line));
        } catch {
          void finish(unavailable('invalid_output'));
        }
      }
    });
    child.stderr.on('data', chunk => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) void finish(unavailable('output_limit'));
    });
    child.stdin.on('error', () => {
      if (!done) void finish(unavailable('stdin_failed'));
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'chalko_quota_probe', title: 'CHALKO quota probe', version: '1.0.0' },
        capabilities: { experimentalApi: false },
      },
    });
  });
}
