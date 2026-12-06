import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { apiEndpoint, apiThrottle, API_THROTTLE_BACKOFF_MS } from './api-agent.mjs';

const LOOPBACK = '127.0.0.1',
  MAX_REQUEST = 2 * 1024 * 1024,
  MAX_ERROR = 64 * 1024;
const matches = (value, token) => {
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(value.slice(7)),
    expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
};
async function readBounded(stream, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const error = (res, status, code) =>
  res
    .writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
    .end(JSON.stringify({ error: { code, message: code } }));

export async function startApiBridge(
  { port = 4147, timeoutMs = 180000, env = process.env } = {},
  { fetchApi = fetch, now = Date.now, wait = (ms, signal) => sleep(ms, undefined, { signal }) } = {},
) {
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 1800000
  )
    throw Error('Invalid API bridge port or timeout');
  const token = env.CHALKO_BRIDGE_TOKEN;
  if (!/^[A-Za-z0-9_.~-]{24,200}$/.test(token ?? ''))
    throw Error('Set CHALKO_BRIDGE_TOKEN to a separate random token (24-200 characters)');
  const endpoint = apiEndpoint(env.CHALKO_API_BASE_URL || 'https://api.deepseek.com'),
    url = new URL(endpoint);
  const key = env.CHALKO_API_KEY || (url.origin === 'https://api.deepseek.com' ? env.DEEPSEEK_API_KEY : null);
  if (!key && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw Error('Set the upstream API key in the invoking environment');
  if (key && (key === token || /[\r\n]/.test(key))) throw Error('Use separate valid bridge and upstream credentials');
  const controllers = new Set();
  const server = createServer(async (req, res) => {
    if (req.headers.host !== LOOPBACK + ':' + server.address().port || req.headers.origin)
      return error(res, 403, 'bridge_origin_denied');
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
      return error(res, 404, 'bridge_chat_completions_only');
    if (!matches(req.headers.authorization, token)) return error(res, 401, 'bridge_auth_required');
    if (controllers.size >= 2) return error(res, 503, 'bridge_busy');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
      return error(res, 415, 'bridge_json_required');
    if (Number(req.headers['content-length']) > MAX_REQUEST) return error(res, 413, 'bridge_request_too_large');
    const controller = new AbortController(),
      { signal } = controller;
    controllers.add(controller);
    const deadline = now() + timeoutMs,
      timer = setTimeout(() => {
        controller.abort();
        if (!req.complete) req.destroy();
      }, timeoutMs);
    res.once('close', () => controller.abort());
    try {
      const body = await readBounded(req.iterator({ destroyOnReturn: false }), MAX_REQUEST);
      if (!body) return error(res, 413, 'bridge_request_too_large');
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return error(res, 400, 'bridge_invalid_json');
      }
      if (typeof parsed?.model !== 'string' || !Array.isArray(parsed.messages))
        return error(res, 400, 'bridge_chat_request_required');
      for (let retry = 0; ; retry++) {
        if (signal.aborted) return;
        const upstream = await fetchApi(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
          body,
          signal,
        });
        const headers = {};
        for (const name of ['content-type', 'retry-after'])
          if (upstream.headers.has(name)) headers[name] = upstream.headers.get(name);
        if (upstream.status !== 429) {
          res.writeHead(upstream.status, headers);
          if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res, { signal });
          else res.end();
          return;
        }
        const raw = upstream.body ? await readBounded(upstream.body, MAX_ERROR) : Buffer.alloc(0);
        if (!raw) return error(res, 429, 'bridge_upstream_limit_response_too_large');
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = null;
        }
        const current = now(),
          limit = apiThrottle(upstream, payload, url.origin, current);
        const delay =
          limit.kind === 'deadline'
            ? Date.parse(limit.retryAt) - current
            : limit.kind === 'backoff'
              ? API_THROTTLE_BACKOFF_MS[retry]
              : null;
        if (
          retry >= API_THROTTLE_BACKOFF_MS.length ||
          !Number.isFinite(delay) ||
          delay < 0 ||
          current + delay >= deadline
        ) {
          res.writeHead(429, headers).end(raw);
          return;
        }
        await wait(delay, signal);
      }
    } catch {
      if (!res.headersSent && !res.destroyed)
        error(res, signal.aborted ? 504 : 502, signal.aborted ? 'bridge_timeout' : 'bridge_upstream_failed');
      else res.destroy();
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const close = () => {
    for (const controller of controllers) controller.abort();
    return new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  };
  return { baseUrl: 'http://' + LOOPBACK + ':' + server.address().port + '/v1', close };
}
