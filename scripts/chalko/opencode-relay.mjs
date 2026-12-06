import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { apiThrottle } from './api-agent.mjs';

export const OPENCODE_UPSTREAM = 'https://opencode.ai/zen/v1/chat/completions';
export const OPENCODE_ANONYMOUS_MODELS = Object.freeze([
  'big-pickle',
  'ling-3.0-flash-fin-free',
  'mimo-v2.5-free',
  'nemotron-3-ultra-free',
  'nemotron-3.5-lightning-free',
]);
const SESSION = /^ses_[A-Za-z0-9]{1,100}$/;
const MAX_REQUEST = 4 * 1024 * 1024,
  MAX_RESPONSE = 4 * 1024 * 1024,
  MAX_ERROR = 65536;
async function bounded(callback, signal) {
  signal.throwIfAborted();
  let interrupted;
  const abort = new Promise((_, reject) => {
    interrupted = () => reject(Error('Relay callback interrupted'));
    signal.addEventListener('abort', interrupted, { once: true });
    if (signal.aborted) interrupted();
  });
  try {
    return await Promise.race([Promise.resolve().then(callback), abort]);
  } finally {
    signal.removeEventListener('abort', interrupted);
  }
}
const loopback = url =>
  url.protocol === 'http:' &&
  ['127.0.0.1', '[::1]'].includes(url.hostname) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash;
const equal = (a, b) =>
  typeof a === 'string' &&
  /^[0-9a-f]{64}$/.test(a) &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** A single-model anonymous relay, never a general proxy. Upstream is fixed in
 * production. The loopback-only override is an injected qualification boundary.
 * Pinned source: session/llm/request.ts 164-190 and provider/provider.ts1651-1676.
 */
export async function startOpenCodeRelay({
  model,
  sessionId,
  onSession = async () => {},
  onObservation = async () => {},
  deadline,
  signal,
  upstream: fixtureUpstream,
  fetchApi = fetch,
  now = Date.now,
} = {}) {
  if (
    !OPENCODE_ANONYMOUS_MODELS.includes(model) ||
    !Number.isFinite(deadline) ||
    deadline <= Date.now() ||
    signal?.aborted
  )
    throw Error('Invalid relay scope');
  const upstream = new URL(fixtureUpstream ?? OPENCODE_UPSTREAM);
  if (fixtureUpstream && (!loopback(upstream) || upstream.pathname !== '/v1/chat/completions'))
    throw Error('Qualification upstream must be an exact loopback ChatCompletions endpoint');
  const token = randomBytes(32).toString('hex'),
    controller = new AbortController(),
    active = new Set(),
    observations = [];
  let boundSession = sessionId ?? null,
    closed = false,
    terminal = false,
    claimed = false;
  if (boundSession && !SESSION.test(boundSession)) throw Error('Invalid relay session');
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, deadline - Date.now()));
  const reject = (res, status = 403) => {
    if (!res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"relay_request_rejected"}}');
    }
  };
  const server = http.createServer((req, res) => {
    const operation = (async () => {
      if (closed || terminal || controller.signal.aborted) return reject(res);
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        req.headers.host !== host ||
        req.headers.origin !== undefined ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
        !equal(req.headers['x-chalko-invocation'], token)
      )
        return reject(res);
      const nativeSession = req.headers['x-opencode-session'];
      if (
        typeof nativeSession !== 'string' ||
        !SESSION.test(nativeSession) ||
        (boundSession && nativeSession !== boundSession)
      )
        return reject(res);
      // Only the SDK's documented anonymous placeholder is accepted, then stripped.
      if (req.headers.authorization !== undefined && req.headers.authorization !== 'Bearer public') return reject(res);
      const requestAbort = new AbortController();
      const disconnect = () => {
        if (!res.writableEnded) requestAbort.abort();
      };
      req.once('aborted', disconnect);
      res.once('close', disconnect);
      try {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > MAX_REQUEST) {
            reject(res, 413);
            return;
          }
          chunks.push(chunk);
        }
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return reject(res, 400);
        }
        if (
          !body ||
          Array.isArray(body) ||
          body.model !== model ||
          body.stream !== true ||
          !Array.isArray(body.messages) ||
          !body.messages.length ||
          (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length))
        )
          return reject(res);
        // A valid authenticated request claims this invocation before any await.
        // Malformed or unauthorized requests never consume that single request.
        if (claimed) {
          terminal = true;
          const observed = {
            sessionId: boundSession,
            source: 'opencode_anonymous_http',
            classification: {
              kind: 'unknown',
              reason: 'opencode_duplicate_request',
              source: 'opencode_anonymous_http',
              retryAt: null,
            },
          };
          observations.push(observed);
          await bounded(() => onObservation(observed), controller.signal);
          return reject(res);
        }
        claimed = true;
        boundSession = nativeSession;
        // Durably persist native identity before any upstream request or child abort.
        await bounded(() => onSession(nativeSession), AbortSignal.any([controller.signal, requestAbort.signal]));
        if (terminal || controller.signal.aborted || requestAbort.signal.aborted)
          throw Error('Relay interrupted before upstream');
        const response = await fetchApi(upstream.href, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, requestAbort.signal]),
          headers: {
            'content-type': 'application/json',
            'x-opencode-session': nativeSession,
            ...(typeof req.headers['x-opencode-request'] === 'string'
              ? { 'x-opencode-request': req.headers['x-opencode-request'] }
              : {}),
          },
          body: Buffer.concat(chunks),
        });
        const receipt = {
          sessionId: nativeSession,
          statusCode: response.status,
          source: 'opencode_anonymous_http',
          providerInvoked: true,
        };
        if (!response.ok) {
          let size = 0;
          const errors = [];
          if (response.body) {
            for await (const chunk of response.body) {
              size += chunk.length;
              if (size > MAX_ERROR) throw Error('Relay error response exceeds limit');
              errors.push(chunk);
            }
          }
          let payload;
          try {
            payload = errors.length ? JSON.parse(Buffer.concat(errors).toString('utf8')) : null;
          } catch {
            payload = null;
          }
          const result = apiThrottle(
            { status: response.status, headers: response.headers },
            payload,
            upstream.origin,
            now(),
          );
          const classification =
            result.kind === 'billing'
              ? { kind: 'billing', reason: 'opencode_billing_or_credit_limit', retryAt: null }
              : result.kind === 'deadline'
                ? { kind: 'quota', reason: 'opencode_rate_limit', retryAt: result.retryAt }
                : {
                    kind: 'unknown',
                    reason:
                      response.status === 429
                        ? 'opencode_rate_limit_without_retry_deadline'
                        : 'opencode_provider_failed',
                    retryAt: null,
                  };
          terminal = true;
          const observed = { ...receipt, classification: { ...classification, source: receipt.source } };
          observations.push(observed);
          await bounded(() => onObservation(observed), controller.signal);
          // Do not release the observed error to native retry logic. Parent process
          // cleanup terminates this read-only call after its checkpoint has settled.
          return;
        }
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
        });
        let size = 0;
        if (response.body) {
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > MAX_RESPONSE) throw Error('Relay response exceeds limit');
            if (!res.write(chunk))
              await new Promise((resolve, reject) => {
                const drain = () => {
                    cleanup();
                    resolve();
                  },
                  close = () => {
                    cleanup();
                    reject(Error('Relay client closed'));
                  },
                  cleanup = () => {
                    res.off('drain', drain);
                    res.off('close', close);
                  };
                res.once('drain', drain);
                res.once('close', close);
              });
          }
        }
        // A 2xx header or final model event is insufficient: attest clean upstream
        // EOF and fully flushed bounded forwarding before recording success.
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            res.off('finish', complete);
            res.off('close', interrupted);
            res.off('error', failed);
          };
          const complete = () => {
              cleanup();
              resolve();
            },
            interrupted = () => {
              cleanup();
              reject(Error('Relay forwarding interrupted'));
            },
            failed = error => {
              cleanup();
              reject(error);
            };
          res.once('finish', complete);
          res.once('close', interrupted);
          res.once('error', failed);
          res.end();
        });
        observations.push({ ...receipt, responseComplete: true });
      } catch {
        if (!closed && !terminal) {
          terminal = true;
          const observed = {
            sessionId: boundSession,
            source: 'opencode_anonymous_http',
            classification: {
              kind: 'unknown',
              reason: controller.signal.aborted ? 'opencode_interrupted' : 'opencode_relay_failed',
              source: 'opencode_anonymous_http',
              retryAt: null,
            },
          };
          observations.push(observed);
          await bounded(() => onObservation(observed), controller.signal).catch(() => {});
        }
        if (!res.destroyed) res.destroy();
      } finally {
        req.off('aborted', disconnect);
        res.off('close', disconnect);
      }
    })().catch(() => {
      if (!res.destroyed) res.destroy();
    });
    active.add(operation);
    void operation.finally(() => active.delete(operation));
  });
  let host;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    host = '127.0.0.1:' + server.address().port;
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    throw error;
  }
  return {
    baseURL: 'http://' + host + '/v1',
    token,
    observations,
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await Promise.allSettled([...active]);
    },
  };
}
