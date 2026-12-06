import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startOpenCodeRelay } from '../scripts/chalko/opencode-relay.mjs';
const session = 'ses_native1',
  model = 'big-pickle';
const deferred = () => {
  let resolve;
  const promise = new Promise(r => (resolve = r));
  return { promise, resolve };
};
async function fixture(
  t,
  {
    status = 200,
    headers = {},
    body = 'data: [DONE]\n\n',
    onSession = async () => {},
    onObservation = async () => {},
    sessionId,
    signal,
    timeoutMs = 5000,
  } = {},
) {
  const requests = [],
    observed = deferred();
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    requests.push({ headers: req.headers, body: JSON.parse(text), path: req.url });
    res.writeHead(status, { 'content-type': status === 200 ? 'text/event-stream' : 'application/json', ...headers });
    res.end(body);
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const relay = await startOpenCodeRelay({
    model,
    sessionId,
    onSession,
    onObservation: async value => {
      observed.resolve(value);
      await onObservation(value);
    },
    signal,
    deadline: Date.now() + timeoutMs,
    upstream: 'http://127.0.0.1:' + upstream.address().port + '/v1/chat/completions',
  });
  t.after(async () => {
    await relay.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  });
  const request = (override = {}) =>
    fetch(relay.baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-chalko-invocation': relay.token,
        'x-opencode-session': session,
        authorization: 'Bearer public',
        ...override.headers,
      },
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: 'user', content: 'local fixture' }],
        ...override.body,
      }),
      ...override.options,
    });
  return { requests, observed, relay, request };
}

test('OpenCode relay forwards exactly one anonymous streaming request after durable session persistence', async t => {
  let persisted = false;
  const f = await fixture(t, {
    onSession: async id => {
      assert.equal(id, session);
      persisted = true;
    },
  });
  const response = await f.request({
    headers: { 'x-secret-token': 'DO_NOT_FORWARD', 'x-opencode-request': 'msg_request1' },
  });
  assert.equal(await response.text(), 'data: [DONE]\n\n');
  assert.equal(persisted, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.relay.observations[0].responseComplete, true);
  assert.equal(f.requests[0].path, '/v1/chat/completions');
  assert.equal(f.requests[0].body.model, model);
  assert.equal(f.requests[0].headers.authorization, undefined);
  assert.equal(f.requests[0].headers['x-chalko-invocation'], undefined);
  assert.equal(f.requests[0].headers['x-secret-token'], undefined);
  assert.equal(f.requests[0].headers['x-opencode-session'], session);
});

test('OpenCode relay rejects unauthenticated, cross-origin, redirected-path, model and session changes', async t => {
  let sessions = 0;
  const f = await fixture(t, { sessionId: session, onSession: async () => sessions++ });
  for (const override of [
    { headers: { 'x-chalko-invocation': 'wrong' } },
    { headers: { 'x-chalko-invocation': 'é'.repeat(64) } },
    { headers: { origin: 'http://evil.example' } },
    { headers: { 'content-type': 'text/plain' } },
    { headers: { authorization: 'Bearer credential' } },
    { headers: { 'x-opencode-session': 'ses_other' } },
    { body: { model: 'other' } },
    { body: { tools: [{ type: 'function' }] } },
    { options: { method: 'PUT' } },
    { options: { body: 'not-json' } },
  ])
    assert.ok((await f.request(override)).status >= 400, JSON.stringify(override));
  const hostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      f.relay.baseURL + '/chat/completions',
      {
        method: 'POST',
        headers: {
          host: 'evil.example',
          'content-type': 'application/json',
          'x-chalko-invocation': f.relay.token,
          'x-opencode-session': session,
        },
      },
      res => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'fixture' }] }));
  });
  assert.equal(hostStatus, 403);
  const pathResponse = await fetch(f.relay.baseURL + '/arbitrary-target', { method: 'POST' });
  assert.equal(pathResponse.status, 403);
  assert.equal(sessions, 0);
  assert.equal(f.requests.length, 0);
});

test('OpenCode relay exposes a long authoritative deadline without releasing it into native retry logic', async t => {
  const checkpoint = deferred(),
    release = deferred();
  let saved = false;
  const f = await fixture(t, {
    status: 429,
    headers: { 'retry-after': '30' },
    body: '{"error":{"code":"rate_limit_exceeded"}}',
    onSession: async () => {
      checkpoint.resolve();
      await release.promise;
      saved = true;
    },
  });
  const response = f.request().catch(() => null);
  await checkpoint.promise;
  assert.equal(f.requests.length, 0);
  release.resolve();
  const observed = await f.observed.promise;
  assert.equal(saved, true);
  assert.equal(observed.classification.kind, 'quota');
  assert.ok(Date.parse(observed.classification.retryAt) > Date.now() + 25000);
  assert.equal(observed.sessionId, session);
  assert.equal(f.requests.length, 1);
  assert.equal(JSON.stringify(observed).includes('rate_limit_exceeded'), false);
  await f.relay.close();
  await response;
});

test('OpenCode relay makes billing terminal and unknown 429 nonretryable', async t => {
  for (const [body, kind] of [
    ['{"error":{"code":"insufficient_quota"}}', 'billing'],
    ['{"error":{"code":"rate_limit_exceeded"}}', 'unknown'],
  ]) {
    const f = await fixture(t, { status: 429, body, headers: kind === 'billing' ? { 'retry-after': '30' } : {} });
    const response = f.request().catch(() => null);
    const observed = await f.observed.promise;
    assert.equal(observed.classification.kind, kind);
    assert.equal(observed.classification.retryAt, null);
    assert.equal(f.requests.length, 1);
    await f.relay.close();
    await response;
  }
});

test('OpenCode relay callback failure and cancellation send no upstream request', async t => {
  const bad = await fixture(t, {
    onSession: async () => {
      throw Error('durable checkpoint failed');
    },
  });
  const pending = bad.request().catch(() => null);
  const observed = await bad.observed.promise;
  assert.equal(observed.classification.kind, 'unknown');
  assert.equal(bad.requests.length, 0);
  await pending;
  const controller = new AbortController(),
    checkpoint = deferred(),
    release = deferred();
  const f = await fixture(t, {
    signal: controller.signal,
    onSession: async () => {
      checkpoint.resolve();
      await release.promise;
    },
  });
  const response = f.request().catch(() => null);
  await checkpoint.promise;
  controller.abort();
  release.resolve();
  await response;
  assert.equal(f.requests.length, 0);
});

test('OpenCode relay refuses arbitrary or insecure upstream routing', async () => {
  for (const upstream of [
    'http://example.com/v1/chat/completions',
    'https://example.com/v1/chat/completions',
    'http://127.0.0.1/arbitrary',
    'http://localhost/v1/chat/completions',
    'http://127.0.0.1/v1/chat/completions?next=evil',
  ])
    await assert.rejects(startOpenCodeRelay({ model, deadline: Date.now() + 1000, upstream }));
});

test('OpenCode relay closes promptly with a never-resolving checkpoint or observer', async t => {
  const entered = deferred();
  const blocked = await fixture(t, {
    onSession: async () => {
      entered.resolve();
      await new Promise(() => {});
    },
  });
  const request = blocked.request().catch(() => null);
  await entered.promise;
  const started = Date.now();
  await blocked.relay.close();
  await request;
  assert.ok(Date.now() - started < 1000);
  assert.equal(blocked.requests.length, 0);
  const observer = await fixture(t, {
    status: 429,
    headers: { 'retry-after': '30' },
    body: '{}',
    onObservation: async () => new Promise(() => {}),
  });
  const response = observer.request().catch(() => null);
  await observer.observed.promise;
  const began = Date.now();
  await observer.relay.close();
  await response;
  assert.ok(Date.now() - began < 1000);
  assert.equal(observer.requests.length, 1);
});

test('OpenCode relay rejects oversized requests and error bodies without forwarding their data', async t => {
  const f = await fixture(t);
  const oversized = await f.request({ body: { messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024) }] } });
  assert.equal(oversized.status, 413);
  assert.equal(f.requests.length, 0);
  const g = await fixture(t, { status: 429, headers: { 'retry-after': '30' }, body: 'x'.repeat(65537) });
  const response = g.request().catch(() => null);
  const observed = await g.observed.promise;
  assert.equal(observed.classification.kind, 'unknown');
  assert.equal(observed.classification.retryAt, null);
  assert.equal(JSON.stringify(observed).includes('xxx'), false);
  await response;
});

test('OpenCode relay blocks a second valid request after success without a second forward', async t => {
  const f = await fixture(t);
  await (await f.request()).text();
  assert.equal((await f.request({ body: { model: 'wrong' } })).status, 403);
  assert.equal(f.relay.observations.length, 1);
  const response = await f.request();
  assert.equal(response.status, 403);
  const observed = await f.observed.promise;
  assert.equal(observed.classification.reason, 'opencode_duplicate_request');
  assert.equal(observed.classification.kind, 'unknown');
  assert.equal(observed.classification.retryAt, null);
  assert.equal(f.requests.length, 1);
});

test('OpenCode relay blocks concurrent valid requests before any second forward', async t => {
  const entered = deferred(),
    release = deferred();
  const f = await fixture(t, {
    onSession: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  const first = f.request().catch(() => null);
  await entered.promise;
  const duplicate = f.request();
  const observed = await f.observed.promise;
  assert.equal(observed.classification.reason, 'opencode_duplicate_request');
  assert.equal((await duplicate).status, 403);
  release.resolve();
  await first;
  assert.equal(f.requests.length, 0);
  assert.equal(f.relay.observations.filter(r => r.providerInvoked === true).length, 0);
});
