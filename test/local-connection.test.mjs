import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalConnection } from '../web/local-connection.mjs';
const tick = () => new Promise(done => setImmediate(done));
function globals(t, fetcher, search = '') {
  const saved = Object.fromEntries(
    ['document', 'location', 'fetch'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { querySelector: () => ({ content: 'enabled' }) },
  });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hostname: '127.0.0.1', search } });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetcher });
  t.after(() => {
    for (const [k, d] of Object.entries(saved))
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
  });
}
test('explicit demo mode performs no local requests', async t => {
  let calls = 0;
  globals(
    t,
    async () => {
      calls++;
    },
    '?mode=demo',
  );
  const c = createLocalConnection({ onData() {}, onOffline() {} });
  assert.equal(c.start(), false);
  await tick();
  c.stop();
  assert.equal(calls, 0);
});
test('a failed first poll reports the offline state so setup help can appear', async t => {
  globals(t, async () => new Response(null, { status: 503 }));
  let offline = 0;
  const c = createLocalConnection({
    onData: () => assert.fail('the service is not connected'),
    onOffline: () => offline++,
  });
  assert.equal(c.start(), true);
  await tick();
  c.stop();
  assert.equal(offline, 1);
});
test('stopping an in-flight local connection prevents late UI callbacks and extra requests', async t => {
  let release, requested;
  const waiting = new Promise(done => (requested = done));
  let callbacks = 0,
    reads = 0;
  globals(t, async path => {
    reads++;
    if (path.endsWith('session')) return Response.json({ apiVersion: 1, token: 'test-token' });
    requested();
    return new Promise(done => (release = done));
  });
  const c = createLocalConnection({
    onData() {
      callbacks++;
    },
    onOffline() {
      callbacks++;
    },
    onVerification() {
      callbacks++;
    },
  });
  c.start();
  await waiting;
  c.stop();
  release(Response.json({ state: 'old' }));
  await tick();
  await tick();
  assert.equal(callbacks, 0);
  assert.equal(reads, 2);
});
test('a restarted connection rejects the older response and refreshes verification only on connection', async t => {
  let release,
    requested,
    stateCalls = 0,
    verificationCalls = 0;
  const waiting = new Promise(done => (requested = done)),
    data = [];
  globals(t, async path => {
    if (path.endsWith('session')) return Response.json({ apiVersion: 1, token: 'test-token' });
    if (path.endsWith('verification')) {
      verificationCalls++;
      return Response.json({ available: false, reason: 'no_task' });
    }
    if (++stateCalls === 1) {
      requested();
      return new Promise(done => (release = done));
    }
    return Response.json({ version: 'new' });
  });
  let received;
  const ready = new Promise(done => (received = done));
  const c = createLocalConnection({
    onData(value) {
      data.push(value.version);
      received();
    },
    onOffline() {},
  });
  c.start();
  await waiting;
  c.stop();
  c.start();
  await ready;
  await tick();
  release(Response.json({ version: 'old' }));
  await tick();
  await tick();
  c.stop();
  assert.deepEqual(data, ['new']);
  assert.equal(verificationCalls, 1);
});
test('an older controller revision never replaces newer committed state; a new controller starts a new sequence', async t => {
  const seen = [];
  let actionBody = { controllerId: 'a', revision: 3 };
  let verificationCalls = 0;
  globals(t, async path => {
    if (path.endsWith('session')) return Response.json({ apiVersion: 1, token: 'test-token' });
    if (path.endsWith('verification')) {
      verificationCalls++;
      return Response.json({ available: false, reason: 'no_task' });
    }
    if (path.endsWith('actions')) return Response.json(actionBody);
    return Response.json({ controllerId: 'a', revision: 5 });
  });
  let received;
  const ready = new Promise(done => (received = done));
  const c = createLocalConnection({
    onData(v) {
      seen.push(v.controllerId + ':' + v.revision);
      received();
    },
    onOffline() {},
  });
  c.start();
  await ready;
  await tick();
  await c.action('pause');
  assert.deepEqual(seen, ['a:5'], 'stale revision ignored');
  assert.equal(verificationCalls, 1);
  actionBody = { controllerId: 'b', revision: 0 };
  await c.action('pause');
  assert.deepEqual(seen, ['a:5', 'b:0']);
  assert.equal(verificationCalls, 2, 'a new controller gets its own verification result');
  c.stop();
});
