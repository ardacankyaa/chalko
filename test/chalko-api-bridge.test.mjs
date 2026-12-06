import test from 'node:test';
import assert from 'node:assert/strict';
import { startApiBridge } from '../scripts/chalko/api-bridge.mjs';
import { parseArguments } from '../scripts/chalko.mjs';

const token = 'local-bridge-test-only-credential',
  env = {
    CHALKO_BRIDGE_TOKEN: token,
    CHALKO_API_KEY: 'upstream-test-only',
    CHALKO_API_BASE_URL: 'https://provider.invalid/v1',
  };
const body = JSON.stringify({
  model: 'fixture',
  messages: [{ role: 'user', content: 'Synthetic request' }],
  stream: true,
});
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
const route = '/chat/completions';
const reject = (code, seconds) =>
  Response.json(
    { error: { code } },
    { status: 429, headers: seconds === undefined ? {} : { 'Retry-After': String(seconds) } },
  );
const post = (baseUrl, options = {}) => fetch(baseUrl + route, { method: 'POST', headers, body, ...options });

test('API bridge retains the one client request across the upstream deadline and streams the final response', async t => {
  const calls = [],
    waits = [];
  let clock = 100000;
  const bridge = await startApiBridge(
    { port: 0, env },
    {
      now: () => clock,
      wait: async delay => {
        waits.push(delay);
        clock += delay;
      },
      fetchApi: async (endpoint, request) => {
        calls.push({
          at: clock,
          endpoint,
          body: request.body.toString(),
          authorization: request.headers.Authorization,
          redirect: request.redirect,
        });
        return calls.length === 1
          ? reject('rate_limit_exceeded', 2)
          : new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', {
              headers: { 'Content-Type': 'text/event-stream' },
            });
      },
    },
  );
  t.after(bridge.close);
  const result = await post(bridge.baseUrl);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'text/event-stream');
  assert.equal(await result.text(), 'data: {"choices":[]}\n\ndata: [DONE]\n\n');
  assert.deepEqual(waits, [2000]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].at - calls[0].at, 2000);
  for (const call of calls) {
    assert.equal(call.endpoint, 'https://provider.invalid/v1/chat/completions');
    assert.equal(call.body, body);
    assert.equal(call.authorization, 'Bearer upstream-test-only');
    assert.equal(call.redirect, 'error');
  }
});

test('API bridge denies browser and unauthenticated calls and returns billing or long reset limits without replay', async t => {
  let calls = 0;
  const bridge = await startApiBridge(
    { port: 0, timeoutMs: 1000, env },
    {
      wait: async () => assert.fail('A billing or out-of-budget wait must not be scheduled'),
      fetchApi: async () => (++calls === 1 ? reject('insufficient_quota', 1) : reject('rate_limit_exceeded', 5)),
    },
  );
  t.after(bridge.close);
  assert.equal((await post(bridge.baseUrl, { headers: { 'Content-Type': 'application/json' } })).status, 401);
  assert.equal((await post(bridge.baseUrl, { headers: { ...headers, Origin: 'https://site.invalid' } })).status, 403);
  assert.equal((await fetch(bridge.baseUrl + '/models', { headers })).status, 404);
  assert.equal(calls, 0);
  const billing = await post(bridge.baseUrl);
  assert.equal((await billing.json()).error.code, 'insufficient_quota');
  const long = await post(bridge.baseUrl);
  assert.equal(long.status, 429);
  assert.equal(long.headers.get('retry-after'), '5');
  assert.equal(calls, 2);
});

test('API bridge stops retrying when the client disconnects', async t => {
  let calls = 0,
    markWaiting,
    markAborted;
  const waiting = new Promise(resolve => {
      markWaiting = resolve;
    }),
    aborted = new Promise(resolve => {
      markAborted = resolve;
    });
  const bridge = await startApiBridge(
    { port: 0, env },
    {
      fetchApi: async () => {
        calls++;
        return reject('rate_limit_exceeded', 2);
      },
      wait: (_, signal) =>
        new Promise((resolve, reject) => {
          markWaiting();
          signal.addEventListener(
            'abort',
            () => {
              markAborted();
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    },
  );
  t.after(bridge.close);
  const controller = new AbortController(),
    request = post(bridge.baseUrl, { signal: controller.signal });
  const failed = assert.rejects(request, { name: 'AbortError' });
  await waiting;
  controller.abort();
  await failed;
  await aborted;
  assert.equal(calls, 1);
});

test('API bridge caps inferred retries at three and rejects unsafe CLI options', async t => {
  let calls = 0,
    clock = 100000;
  const waits = [];
  const bridge = await startApiBridge(
    { port: 0, env },
    {
      now: () => clock,
      wait: async delay => {
        waits.push(delay);
        clock += delay;
      },
      fetchApi: async () => {
        calls++;
        return reject('rate_limit_exceeded');
      },
    },
  );
  t.after(bridge.close);
  assert.equal((await post(bridge.baseUrl)).status, 429);
  assert.equal(calls, 4);
  assert.deepEqual(waits, [5000, 15000, 45000]);
  assert.deepEqual(parseArguments(['api-bridge', '--port', '4148', '--timeout-seconds', '60']), {
    command: 'api-bridge',
    port: 4148,
    timeoutMs: 60000,
  });
  assert.throws(() => parseArguments(['api-bridge', '--host', '0.0.0.0']), /Usage:/);
  await assert.rejects(
    () => startApiBridge({ port: 0, env: { ...env, CHALKO_BRIDGE_TOKEN: env.CHALKO_API_KEY } }),
    /token/i,
  );
});
