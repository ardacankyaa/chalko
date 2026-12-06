import { normalizeUsage } from './usage.mjs';

const DEEPSEEK = 'https://api.deepseek.com';
const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/;
const pending = new Set();
export const API_THROTTLE_BACKOFF_MS = Object.freeze([5000, 15000, 45000]);

export function apiEndpoint(value = process.env.CHALKO_API_BASE_URL || DEEPSEEK) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href.length > 2048
  )
    throw Error('Use an HTTPS API base URL or an HTTP loopback endpoint without embedded credentials');
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
  return url.href;
}

export function stopApiRequests() {
  for (const controller of pending) controller.abort();
}

function retryDeadline(value, now) {
  if (!value) return null;
  const deadline = /^\d+$/.test(value.trim()) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(deadline) && deadline > now && deadline < 8640000000000000
    ? new Date(deadline).toISOString()
    : null;
}

export function apiThrottle({ status, headers }, payload, origin, now) {
  const codes = [payload?.error?.code, payload?.error?.type];
  if (
    status === 402 ||
    codes.some(code =>
      ['insufficient_quota', 'insufficient_balance', 'billing_hard_limit_reached', 'credit_balance_exhausted'].includes(
        code,
      ),
    )
  )
    return { kind: 'billing' };
  if (status !== 429) return { kind: 'other' };
  const retryAt = retryDeadline(headers.get('Retry-After'), now);
  if (retryAt) return { kind: 'deadline', retryAt };
  // DeepSeek documents HTTP 429 as a temporary concurrency/QPS limit.
  return { kind: origin === DEEPSEEK || codes.includes('rate_limit_exceeded') ? 'backoff' : 'unknown' };
}

async function readJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader(),
    chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REPLY_BYTES) throw Error('Response exceeds the allowed size');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function apiUsage(raw) {
  const inputTokens = raw?.prompt_tokens,
    outputTokens = raw?.completion_tokens;
  if (
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    (raw.total_tokens != null && raw.total_tokens !== inputTokens + outputTokens)
  )
    return null;
  const measured = normalizeUsage(
    {
      inputTokens,
      outputTokens,
      cachedInputTokens: raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens,
      reasoningOutputTokens: raw.completion_tokens_details?.reasoning_tokens,
    },
    { adapter: 'api', scope: 'call' },
  );
  return measured?.accountingStatus === 'complete' ? measured : null;
}

export async function runApiAgent(options, { fetchApi = fetch, env = process.env, now = Date.now, signal } = {}) {
  const empty = { text: '', usage: null, sessionId: null, command: [], exitCode: null };
  const blocked = reason => ({ ...empty, status: 'blocked', reason, providerInvoked: false });
  if (signal?.aborted) return blocked('api_cancelled_before_dispatch');
  if (options.readOnly === false || options.registeredProductChecks) return blocked('api_tools_unavailable');
  if (
    typeof options.prompt !== 'string' ||
    !options.prompt.trim() ||
    Buffer.byteLength(options.prompt) > 128 * 1024 ||
    typeof options.model !== 'string' ||
    !MODEL.test(options.model)
  )
    return blocked('api_model_or_prompt_invalid');
  let endpoint;
  try {
    endpoint = apiEndpoint(env.CHALKO_API_BASE_URL || DEEPSEEK);
    if (options.apiEndpoint !== undefined && apiEndpoint(options.apiEndpoint) !== endpoint)
      return blocked('api_endpoint_changed_start_new_task');
  } catch {
    return blocked('invalid_api_endpoint');
  }
  const url = new URL(endpoint),
    key = env.CHALKO_API_KEY || (url.origin === DEEPSEEK ? env.DEEPSEEK_API_KEY : null);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!key && !loopback) return blocked('api_key_missing');
  if (key && /[\r\n]/.test(key)) return blocked('invalid_api_key');
  const timeoutMs = options.timeoutMs ?? 180000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) return blocked('invalid_api_timeout');
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  pending.add(controller);
  try {
    const response = await fetchApi(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: requestSignal,
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({
        model: options.model,
        messages: [
          {
            role: 'user',
            content: options.apiImages?.length
              ? [{ type: 'text', text: options.prompt }, ...options.apiImages]
              : options.prompt,
          },
        ],
        stream: false,
        max_tokens: 16384,
        ...(options.effort ? { reasoning_effort: options.effort } : {}),
      }),
    });
    if (!response.ok) {
      const payload = await readJson(response).catch(() => null);
      const limit = apiThrottle(response, payload, url.origin, now());
      if (limit.kind === 'billing') return blocked('api_billing_or_credit_limit');
      if (limit.kind === 'deadline') return { ...blocked('api_rate_limit'), status: 'quota', retryAt: limit.retryAt };
      if (limit.kind === 'backoff') return { ...blocked('api_throttle_backoff'), status: 'quota' };
      if (limit.kind === 'unknown') return blocked('api_rate_limit_without_retry_deadline');
      if (response.status < 500) return blocked('api_http_' + response.status);
      return { ...empty, status: 'blocked', reason: 'api_http_' + response.status, providerInvoked: true };
    }
    const payload = await readJson(response),
      choice = payload?.choices?.[0],
      text = choice?.message?.content,
      usage = apiUsage(payload?.usage);
    const completed =
      choice?.finish_reason === 'stop' && typeof text === 'string' && text.trim() && !choice.message.tool_calls?.length;
    return {
      ...empty,
      status: completed ? 'completed' : 'blocked',
      text: completed ? text : '',
      usage,
      providerInvoked: true,
      reason: completed ? null : 'api_completion_incomplete',
      usageEvidence: { status: usage ? 'complete' : 'unknown', source: 'api-response', terminalResultObserved: true },
      exitCode: completed ? 0 : null,
    };
  } catch {
    return {
      ...empty,
      status: 'blocked',
      reason: requestSignal.aborted ? 'api_timeout_or_cancelled' : 'api_transport_or_response_failed',
      providerInvoked: true,
    };
  } finally {
    clearTimeout(timer);
    pending.delete(controller);
  }
}
