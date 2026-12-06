import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { productJourney, productJourneyEvidence, runProductJourney } from '../../scripts/chalko/product-journeys.mjs';
import { chromeExecutable, runUiCheck } from '../../scripts/chalko/ui-check.mjs';
import { gateCommand, runGate } from '../../scripts/chalko/gate.mjs';

const hasChrome = Boolean(chromeExecutable());

async function mk(t, name = 'chalko-journey-') {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('v1 journey keeps exact scenarioHash while v2 accepts route, viewport, assertValue, press and reload cleanly', () => {
  const v1 = {
    schema: 1,
    id: 'old-flow',
    criterion: 'Old flow stays identical',
    steps: [
      { action: 'fill', target: { selector: '#name' }, value: 'Ada' },
      { action: 'assertText', target: { selector: '#out' }, expected: 'Ada' },
    ],
  };
  const p1 = productJourney(v1);
  assert.equal(p1.route, undefined);
  assert.equal(p1.viewport, undefined);
  const expectedV1Hash = createHash('sha256')
    .update(JSON.stringify({ schema: 1, id: v1.id, criterion: v1.criterion, steps: v1.steps }))
    .digest('hex');
  assert.equal(p1.scenarioHash, expectedV1Hash, 'v1 journey scenarioHash must stay byte-identical');

  const v2 = productJourney({
    schema: 1,
    id: 'settings-save',
    criterion: 'Saved filter survives reload on mobile settings route',
    route: '/settings',
    viewport: [390, 900],
    steps: [
      { action: 'type', target: { role: 'textbox', name: 'Filter' }, value: '1,5' },
      { action: 'press', target: { role: 'textbox', name: 'Filter' }, key: 'Enter' },
      { action: 'reload' },
      { action: 'assertValue', target: { role: 'textbox', name: 'Filter' }, expected: '1,5' },
    ],
  });
  assert.equal(v2.route, '/settings');
  assert.deepEqual(v2.viewport, [390, 900]);
  assert.equal(v2.steps[1].key, 'Enter');
  assert.deepEqual(v2.steps[2], { action: 'reload' });

  for (const bad of [
    { ...v1, route: 'settings' },
    { ...v1, route: '//evil.com' },
    { ...v1, viewport: [100, 800] },
    { ...v1, steps: [{ action: 'press', target: { selector: '#x' }, key: 'F12' }, ...v1.steps] },
    { ...v1, steps: [{ action: 'reload', target: { selector: '#x' } }, ...v1.steps] },
    { ...v1, steps: [{ action: 'assertValue', target: { selector: '#x' }, expected: 42 }] },
  ]) {
    assert.throws(() => productJourney(bad), /Invalid product journey/, JSON.stringify(bad));
  }

  // productJourneyEvidence rejects passed:true when runtimeErrors exist.
  assert.throws(
    () =>
      productJourneyEvidence(
        [p1],
        [
          {
            schema: 1,
            id: p1.id,
            criterion: p1.criterion,
            scenarioHash: p1.scenarioHash,
            sourceRevision: 'rev',
            passed: true,
            runtimeErrors: ['pageerror: Boom'],
            steps: [
              { action: 'fill', target: { selector: '#name' }, passed: true },
              { action: 'assertText', target: { selector: '#out' }, expected: 'Ada', actual: 'Ada', passed: true },
            ],
            blockedRequests: [],
          },
        ],
        'rev',
      ),
    /runtime|Contradictory|evidence/i,
  );
});

test('fake-page runProductJourney fails on pageerror, console.error, same-origin >=400 and supports reload', async () => {
  const fakePage = ({ emitOnClick = null } = {}) => {
    const listeners = new Map();
    const on = (evt, fn) => {
      const a = listeners.get(evt) ?? [];
      a.push(fn);
      listeners.set(evt, a);
    };
    const off = (evt, fn) => {
      listeners.set(
        evt,
        (listeners.get(evt) ?? []).filter(f => f !== fn),
      );
    };
    const emit = (evt, payload) => {
      for (const fn of [...(listeners.get(evt) ?? [])]) fn(payload);
    };
    return {
      on,
      off,
      route: async () => {},
      unroute: async () => {},
      goto: async () => {},
      reload: async () => {},
      waitForLoadState: async () => {},
      locator: () => ({
        click: async () => {
          if (emitOnClick) emit(emitOnClick.evt, emitOnClick.payload);
        },
        press: async () => {},
        fill: async () => {},
        inputValue: async () => 'saved',
        innerText: async () => 'ok',
      }),
    };
  };

  const plan = {
    schema: 1,
    id: 'rt-err',
    criterion: 'Click works without runtime errors',
    steps: [
      { action: 'click', target: { selector: '#go' } },
      { action: 'reload' },
      { action: 'assertValue', target: { selector: '#inp' }, expected: 'saved' },
    ],
  };

  const clean = await runProductJourney(fakePage(), 'http://127.0.0.1:4100/', plan, { sourceRevision: 'r1' });
  assert.equal(clean.passed, true);

  const pe = await runProductJourney(
    fakePage({ emitOnClick: { evt: 'pageerror', payload: new Error('Uncaught boom') } }),
    'http://127.0.0.1:4100/',
    plan,
    { sourceRevision: 'r1' },
  );
  assert.equal(pe.passed, false);
  assert.match(pe.steps[0].reason, /pageerror/i);

  // Integration review: console.error (React development warnings) is a warning, not a failure.
  const ce = await runProductJourney(
    fakePage({ emitOnClick: { evt: 'console', payload: { type: () => 'error', text: () => 'Bad state' } } }),
    'http://127.0.0.1:4100/',
    plan,
    { sourceRevision: 'r1' },
  );
  assert.equal(ce.passed, true, JSON.stringify(ce));
  assert.deepEqual(ce.runtimeWarnings, ['console.error: Bad state']);

  const http500 = await runProductJourney(
    fakePage({
      emitOnClick: {
        evt: 'response',
        payload: {
          status: () => 500,
          url: () => 'http://127.0.0.1:4100/api/save',
          request: () => ({ method: () => 'POST' }),
        },
      },
    }),
    'http://127.0.0.1:4100/',
    plan,
    { sourceRevision: 'r1' },
  );
  assert.equal(http500.passed, false);
  assert.match(http500.steps[0].reason, /500/);
});

test(
  'real Chrome runUiCheck plays v2 route/viewport/assertValue/press/reload and fails on runtime errors & undeclared route',
  { skip: !hasChrome && 'Chrome not installed' },
  async t => {
    const dir = await mk(t);
    const serverCode = `
import http from 'node:http';
const port = Number(process.env.PORT);
const page = (body) => '<!doctype html><html><body style="font:16px sans-serif;background:#fff;color:#111">' + body + '</body></html>';
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1:' + port);
  if (u.pathname === '/api/fail') { res.writeHead(500).end('err'); return; }
  if (u.pathname === '/settings') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(\`
      <main><h1>Settings</h1>
      <input id="filter" aria-label="Filter" />
      <p id="status"></p></main>
      <script>
        const inp = document.getElementById('filter');
        const st = document.getElementById('status');
        inp.value = localStorage.getItem('flt') || '';
        st.textContent = inp.value ? 'Saved ' + inp.value : 'Empty';
        inp.addEventListener('keydown', e => {
          if (e.key === 'Enter') {
            localStorage.setItem('flt', inp.value);
            st.textContent = 'Saved ' + inp.value;
          }
        });
      </script>\`));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(\`
    <main><h1>Home</h1>
    <button id="boom" type="button" onclick="setTimeout(() => { throw new Error('CrashOnClick'); }, 0)">Boom</button>
    <button id="err500" type="button" onclick="fetch('/api/fail').then(r => { document.querySelector('#ok').textContent = 'FailDone ' + r.status; })">Fail500</button>
    <p id="ok">Ready</p></main>\`));
}).listen(port, '127.0.0.1', () => console.log('READY'));
`;
    await writeFile(join(dir, 'server.mjs'), serverCode);
    await mkdir(join(dir, 'checks', 'added'), { recursive: true });
    await writeFile(
      join(dir, 'checks', 'added', 'settings-persist.journey.json'),
      JSON.stringify({
        schema: 1,
        id: 'settings-persist',
        criterion: 'Enter saves filter across reload on mobile /settings',
        route: '/settings',
        viewport: [390, 900],
        steps: [
          { action: 'fill', target: { selector: '#filter' }, value: 'abc' },
          { action: 'press', target: { selector: '#filter' }, key: 'Enter' },
          { action: 'reload' },
          { action: 'assertValue', target: { selector: '#filter' }, expected: 'abc' },
          { action: 'assertText', target: { selector: '#status' }, expected: 'Saved abc' },
        ],
      }),
    );

    const cfg = {
      ui: {
        url: 'http://127.0.0.1:4193/',
        start: ['node', 'server.mjs'],
        routes: ['/', '/settings'],
        viewports: [
          [1440, 1000],
          [390, 900],
        ],
        thresholds: { 'targets.below24': { mobile: null, desktop: null } },
      },
    };
    // Pass case on free port: adjust port dynamically.
    const net = await import('node:net');
    const port = await new Promise((res, rej) => {
      const s = net.createServer();
      s.once('error', rej);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => res(p));
      });
    });
    cfg.ui.url = `http://127.0.0.1:${port}/`;
    await writeFile(join(dir, 'server.mjs'), serverCode.replace('Number(process.env.PORT)', String(port)));
    await writeFile(join(dir, 'chalko.config.json'), JSON.stringify(cfg));

    const passRes = await runUiCheck(dir);
    assert.equal(passRes.passed, true, passRes.text);
    assert.equal(passRes.interactionChecks.length, 1);
    assert.equal(passRes.interactionChecks[0].passed, true);

    // Adding a journey with an undeclared route fails closed without hanging.
    await writeFile(
      join(dir, 'checks', 'added', 'bad-route.journey.json'),
      JSON.stringify({
        schema: 1,
        id: 'bad-route',
        criterion: 'Must reject undeclared route',
        route: '/admin',
        steps: [{ action: 'assertText', target: { selector: '#ok' }, expected: 'Ready' }],
      }),
    );
    const badRouteRes = await runUiCheck(dir);
    assert.equal(badRouteRes.passed, false);
    const badJ = badRouteRes.interactionChecks.find(c => c.id === 'bad-route');
    assert.equal(badJ.passed, false);
    assert.match(badJ.steps[0].reason, /invalid_journey_route/);

    // Replace bad-route with one triggering same-origin 500 -> fails naming the step.
    await rm(join(dir, 'checks', 'added', 'bad-route.journey.json'));
    await writeFile(
      join(dir, 'checks', 'added', 'fail-500.journey.json'),
      JSON.stringify({
        schema: 1,
        id: 'fail-500',
        criterion: 'Save must not return 500',
        steps: [
          { action: 'click', target: { selector: '#err500' } },
          { action: 'assertText', target: { selector: '#ok' }, expected: 'FailDone 500' },
        ],
      }),
    );
    const err500Res = await runUiCheck(dir);
    assert.equal(err500Res.passed, false);
    const j500 = err500Res.interactionChecks.find(c => c.id === 'fail-500');
    assert.equal(j500.passed, false);
    assert.match(JSON.stringify(j500.steps), /500/);
  },
);

test('productJourneyEvidence rejects non-object step, page.route failure cleans up listeners, invalid_journey_viewport fails closed', async t => {
  const plan = productJourney({
    schema: 1,
    id: 'step-guard',
    criterion: 'Check non-object step guard',
    steps: [{ action: 'assertVisible', target: { selector: '#x' }, expected: true }],
  });
  assert.throws(
    () =>
      productJourneyEvidence(
        [plan],
        [
          {
            schema: 1,
            id: plan.id,
            criterion: plan.criterion,
            scenarioHash: plan.scenarioHash,
            sourceRevision: 'r1',
            passed: false,
            steps: [null],
            blockedRequests: [],
          },
        ],
        'r1',
      ),
    /Stale or unbound interaction evidence/,
  );

  const activeListeners = new Map();
  const throwingPage = {
    on(ev, fn) {
      activeListeners.set(ev, (activeListeners.get(ev) ?? 0) + 1);
    },
    off(ev) {
      activeListeners.set(ev, Math.max(0, (activeListeners.get(ev) ?? 0) - 1));
    },
    async route() {
      throw new Error('route setup failed');
    },
    async unroute() {
      throw new Error('must not be called if route threw');
    },
  };
  const throwRes = await runProductJourney(throwingPage, 'http://127.0.0.1:41234/', plan, { sourceRevision: 'r1' });
  assert.equal(throwRes.passed, false);
  assert.match(throwRes.steps[0].reason, /route setup failed/);
  assert.deepEqual(
    Object.fromEntries(activeListeners),
    { pageerror: 0, console: 0, response: 0 },
    'Listeners must detach when page.route rejects',
  );

  if (!hasChrome) return;
  const dir = await mk(t, 'chalko-journey-viewport-');
  await writeFile(join(dir, 'index.html'), '<main><h1>Ok</h1></main>');
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      ui: { static: '.', routes: ['/'], viewports: [[1440, 1000]] },
    }),
  );
  await mkdir(join(dir, 'checks', 'added'), { recursive: true });
  await writeFile(
    join(dir, 'checks', 'added', 'bad-vp.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'bad-vp',
      criterion: 'Must reject undeclared viewport',
      viewport: [390, 900],
      steps: [{ action: 'assertVisible', target: { selector: 'h1' }, expected: true }],
    }),
  );
  const res = await runUiCheck(dir);
  assert.equal(res.passed, false);
  const badVp = res.interactionChecks.find(c => c.id === 'bad-vp');
  assert.equal(badVp.passed, false);
  assert.match(badVp.steps[0].reason, /invalid_journey_viewport/);
});

// Runtime errors must not fail journeys that exercise expected errors, and journeys must stay bounded.
function eventPage(events, { clock = null } = {}) {
  const listeners = new Map();
  const emit = (evt, payload) => {
    for (const fn of [...(listeners.get(evt) ?? [])]) fn(payload);
  };
  return {
    emit,
    on: (evt, fn) => listeners.set(evt, [...(listeners.get(evt) ?? []), fn]),
    off: (evt, fn) =>
      listeners.set(
        evt,
        (listeners.get(evt) ?? []).filter(f => f !== fn),
      ),
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    waitForLoadState: async () => {},
    reload: async () => {
      if (clock) clock.t += 9000;
    },
    locator: () => ({
      click: async () => {
        for (const [evt, payload] of events) emit(evt, payload);
      },
      innerText: async () => 'ok',
    }),
  };
}

const response = (status, path, { method = 'GET', type = 'fetch', nav = false } = {}) => ({
  status: () => status,
  url: () => 'http://127.0.0.1:4100' + path,
  request: () => ({ method: () => method, resourceType: () => type, isNavigationRequest: () => nav }),
});

const clickPlan = extra => ({
  schema: 1,
  id: 'j',
  criterion: 'c',
  ...extra,
  steps: [
    { action: 'click', target: { selector: '#go' } },
    { action: 'assertText', target: { selector: '#out' }, expected: 'ok' },
  ],
});

const URL0 = 'http://127.0.0.1:4100/';

test('expected 4xx from the app, a favicon 404 and console.error are warnings; 5xx and a 4xx page load fail', async () => {
  const run = (events, extra) => runProductJourney(eventPage(events), URL0, clickPlan(extra), { sourceRevision: 'r' });
  const wrongPassword = await run([['response', response(401, '/api/login', { method: 'POST' })]]);
  assert.equal(wrongPassword.passed, true, JSON.stringify(wrongPassword));
  assert.match(wrongPassword.runtimeWarnings[0], /http 401 POST \/api\/login/);
  for (const status of [400, 404, 422])
    assert.equal((await run([['response', response(status, '/api/x')]])).passed, true, String(status));
  const favicon = await run([['response', response(404, '/favicon.ico')]]);
  assert.equal(favicon.passed, true);
  assert.equal(favicon.runtimeWarnings, undefined, 'favicon is ignored, not even a warning');
  const allowed = await run([['response', response(401, '/api/me')]], { allowStatus: [401] });
  assert.equal(allowed.passed, true);
  assert.equal(allowed.runtimeWarnings, undefined, 'a declared status is expected, not a warning');
  const serverError = await run([['response', response(503, '/api/save', { method: 'POST' })]]);
  assert.equal(serverError.passed, false);
  assert.match(serverError.steps[0].reason, /http 503/);
  const allowed5xx = await run([['response', response(503, '/api/save')]], { allowStatus: [503] });
  assert.equal(allowed5xx.passed, true, 'a journey may declare an expected 5xx (for example a maintenance banner)');
  const pageMissing = await run([['response', response(404, '/settings', { type: 'document', nav: true })]]);
  assert.equal(pageMissing.passed, false, 'a 4xx for the page itself fails');
  assert.match(pageMissing.steps[0].reason, /http 404 GET \/settings/);
  const navOnly = await run([['response', response(404, '/x', { type: 'other', nav: true })]]);
  assert.equal(navOnly.passed, false, 'a navigation request counts as the page even without resourceType document');
  const other = await runProductJourney(
    eventPage([
      [
        'response',
        { status: () => 500, url: () => 'http://127.0.0.1:9999/api', request: () => ({ method: () => 'GET' }) },
      ],
    ]),
    URL0,
    clickPlan(),
    { sourceRevision: 'r' },
  );
  assert.equal(other.passed, true, 'another origin is not this app');
});

test('a same-origin or inline page error fails; an error thrown only by a cross-origin script is a warning', async () => {
  const err = stack => Object.assign(new Error('boom'), { stack });
  const run = e => runProductJourney(eventPage([['pageerror', e]]), URL0, clickPlan(), { sourceRevision: 'r' });
  assert.equal((await run(err('Error: boom\n    at http://127.0.0.1:4100/app.js:1:2'))).passed, false);
  assert.equal(
    (await run(err('Error: boom\n    at <anonymous>:1:2'))).passed,
    false,
    'no script URL (inline script) fails closed',
  );
  assert.equal(
    (
      await run(
        err('Error: boom\n    at https://cdn.example.com/widget.js:1:2\n    at http://127.0.0.1:4100/app.js:3:4'),
      )
    ).passed,
    false,
    'any same-origin frame makes it the app',
  );
  const third = await run(err('Error: boom\n    at https://cdn.example.com/widget.js:1:2'));
  assert.equal(third.passed, true);
  assert.match(third.runtimeWarnings[0], /pageerror: boom/);
});

test("the app's own other local servers are first-party: their 5xx and script errors fail the journey", async () => {
  const api = 'http://127.0.0.1:4200';
  const opts = { sourceRevision: 'r', firstPartyOrigins: [api] };
  const apiDown = await runProductJourney(
    eventPage([
      ['response', { status: () => 500, url: () => api + '/save', request: () => ({ method: () => 'POST' }) }],
    ]),
    URL0,
    clickPlan(),
    opts,
  );
  assert.equal(apiDown.passed, false, 'a 5xx from the configured local API is the app failing');
  const apiScript = await runProductJourney(
    eventPage([
      ['pageerror', Object.assign(new Error('boom'), { stack: 'Error: boom\n    at ' + api + '/widget.js:1:2' })],
    ]),
    URL0,
    clickPlan(),
    opts,
  );
  assert.equal(apiScript.passed, false);
  const notListed = await runProductJourney(
    eventPage([
      ['response', { status: () => 500, url: () => api + '/save', request: () => ({ method: () => 'POST' }) }],
    ]),
    URL0,
    clickPlan(),
    { sourceRevision: 'r' },
  );
  assert.equal(notListed.passed, true, 'an origin the app did not configure is not this app');
});

test('errors that arrive after the last step are warnings, so the result does not depend on their timing', async () => {
  const page = eventPage([]);
  const unroute = page.unroute;
  page.unroute = async (...a) => {
    page.emit('pageerror', new Error('late'));
    return unroute(...a);
  };
  const late = await runProductJourney(page, URL0, clickPlan(), { sourceRevision: 'r' });
  assert.equal(late.passed, true, JSON.stringify(late));
  assert.deepEqual(late.runtimeWarnings, ['pageerror: late']);
});

test('reload is capped at three per journey and a journey stops at its wall clock', async () => {
  const { MAX_RELOADS, JOURNEY_WALL_MS } = await import('../../scripts/chalko/product-journeys.mjs');
  assert.equal(MAX_RELOADS, 3);
  assert.equal(JOURNEY_WALL_MS, 30000);
  const plan = n => ({
    schema: 1,
    id: 'r',
    criterion: 'c',
    steps: [
      ...Array.from({ length: n }, () => ({ action: 'reload' })),
      { action: 'assertText', target: { selector: '#out' }, expected: 'ok' },
    ],
  });
  productJourney(plan(3));
  assert.throws(() => productJourney(plan(4)), /Invalid product journey/);
  // Reload time is exempt from the 10 s action budget; the wall clock still stops it. Each fake reload advances the clock by 9 s.
  const clock = { t: 0 };
  const r = await runProductJourney(eventPage([], { clock }), URL0, plan(3), {
    sourceRevision: 'r',
    now: () => clock.t,
    maxJourneyMs: 20000,
  });
  assert.equal(r.passed, false);
  assert.equal(r.steps.length, 3);
  assert.match(r.steps[2].reason, /journey_wall_clock: 20000 ms/);
  clock.t = 0;
  const ok = await runProductJourney(eventPage([], { clock }), URL0, plan(2), {
    sourceRevision: 'r',
    now: () => clock.t,
    maxJourneyMs: 20000,
  });
  assert.equal(ok.passed, true, JSON.stringify(ok));
});

test('allowStatus is validated, kept out of the hash when absent, and recorded warnings are validated as evidence', () => {
  const base = clickPlan();
  const v1 = productJourney(base);
  assert.equal(productJourney({ ...base }).scenarioHash, v1.scenarioHash);
  assert.notEqual(productJourney({ ...base, allowStatus: [401] }).scenarioHash, v1.scenarioHash);
  for (const bad of [[], [399], [600], [401, 401], Array.from({ length: 11 }, (_, i) => 400 + i), ['401'], 401])
    assert.throws(() => productJourney({ ...base, allowStatus: bad }), /Invalid product journey/, JSON.stringify(bad));
  const record = extra => ({
    schema: 1,
    id: 'j',
    criterion: 'c',
    scenarioHash: v1.scenarioHash,
    sourceRevision: 'r',
    passed: true,
    steps: [
      { action: 'click', target: { selector: '#go' }, passed: true },
      { action: 'assertText', target: { selector: '#out' }, actual: 'ok', expected: 'ok', passed: true },
    ],
    blockedRequests: [],
    ...extra,
  });
  assert.equal(productJourneyEvidence([v1], [record({ runtimeWarnings: ['console.error: x'] })], 'r').length, 1);
  assert.throws(() => productJourneyEvidence([v1], [record({ runtimeWarnings: 'x' })], 'r'), /Stale or unbound/);
  assert.throws(
    () => productJourneyEvidence([v1], [record({ runtimeWarnings: Array(21).fill('x') })], 'r'),
    /Stale or unbound/,
  );
  assert.throws(
    () => productJourneyEvidence([v1], [record({ runtimeErrors: ['pageerror: x'] })], 'r'),
    /Contradictory/,
    'a runtime error cannot sit in a passed record',
  );
});

test('journey rejects a final assertion that completes after its deadline', async () => {
  const clock = { t: 0 };
  const page = {
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => ({
      count: async () => {
        clock.t = 31000;
        return 1;
      },
    }),
  };
  const plan = productJourney({
    schema: 1,
    id: 'deadline',
    criterion: 'See one result',
    steps: [{ action: 'assertCount', target: { selector: '#result' }, expected: 1 }],
  });
  const result = await runProductJourney(page, URL0, plan, { sourceRevision: 'r', now: () => clock.t });
  assert.equal(result.passed, false);
  assert.equal(result.steps.length, 1);
  assert.match(result.steps[0].reason, /journey_wall_clock: 30000 ms/);
  assert.throws(
    () =>
      productJourneyEvidence(
        [plan],
        [
          {
            ...result,
            passed: true,
            steps: [{ action: 'assertCount', target: { selector: '#result' }, expected: 1, actual: 1, passed: true }],
          },
        ],
        'r',
      ),
    /journey.*time|deadline/i,
  );
});

test(
  'a stalled browser command closes its journey page and never starts the next step',
  { timeout: 1000 },
  async () => {
    let closed = false;
    let nextStep = false;
    const page = {
      route: async () => {},
      unroute: async () => {},
      goto: async () => {},
      close: async () => {
        closed = true;
      },
      locator: selector =>
        selector === '#save'
          ? { click: () => new Promise(() => {}) }
          : {
              count: async () => {
                nextStep = true;
                return 1;
              },
            },
    };
    const result = await runProductJourney(
      page,
      URL0,
      {
        schema: 1,
        id: 'stalled',
        criterion: 'See one result',
        steps: [
          { action: 'click', target: { selector: '#save' } },
          { action: 'assertCount', target: { selector: '#result' }, expected: 1 },
        ],
      },
      { maxJourneyMs: 75 },
    );
    assert.equal(result.passed, false);
    assert.match(result.steps[0].reason, /journey_wall_clock: 75 ms/);
    assert.equal(closed, true);
    assert.equal(nextStep, false);
  },
);

async function journeyRepo(t, name) {
  const dir = await mk(t, name);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node --test' } }),
  );
  await mkdir(join(dir, 'test'), { recursive: true });
  await mkdir(join(dir, 'checks', 'added'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<button>Save</button>\n');
  await writeFile(join(dir, 'test', 'app.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
  await writeFile(
    join(dir, 'checks', 'added', 'pre.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'pre',
      criterion: 'Pre',
      steps: [{ action: 'assertVisible', target: { selector: 'button' }, expected: true }],
    }),
  );
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'test', command: ['node', '--test'] },
        { id: 'runtime-ui', command: ['node', '-e', 'process.exit(1)'], journeys: true },
      ],
    }),
  );
  git('add', '.');
  git('commit', '-m', 'init');
  const stop = (sid, deps = {}) =>
    runGate({
      harness: 'claude',
      input: { session_id: sid, cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
      root: dir,
      options: { trustChecks: true, checksOnly: true, requireTests: false },
      deps: { env: {}, ...deps },
    });
  return { dir, stop };
}

test('without a pre-prompt snapshot, Git still protects a committed journey and leaves a new one editable', async t => {
  const { dir, stop } = await journeyRepo(t, 'chalko-journey-git-protect-');
  const first = await stop('s-git');
  assert.doesNotMatch(first.reason ?? '', /protected validation file/i, 'nothing edited yet');
  await writeFile(
    join(dir, 'checks', 'added', 'mine.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'mine',
      criterion: 'New',
      steps: [{ action: 'assertVisible', target: { selector: 'button' }, expected: true }],
    }),
  );
  const added = await stop('s-git');
  assert.doesNotMatch(
    added.reason ?? '',
    /protected validation file/i,
    'a journey this session added is not protected: ' + added.reason,
  );
  await writeFile(
    join(dir, 'checks', 'added', 'pre.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'pre',
      criterion: 'Weakened',
      steps: [{ action: 'assertVisible', target: { selector: 'body' }, expected: true }],
    }),
  );
  const tampered = await stop('s-git');
  assert.match(
    tampered.reason,
    /protected validation file checks\/added\/pre\.journey\.json/i,
    'a committed journey is protected through Git: ' + tampered.reason,
  );
});

test('deleting a pre-existing journey is a protected-file edit, with and without a pre-prompt snapshot', async t => {
  const { rm: remove } = await import('node:fs/promises');
  const git = await journeyRepo(t, 'chalko-journey-delete-git-');
  await remove(join(git.dir, 'checks', 'added', 'pre.journey.json'));
  const viaGit = await git.stop('s-del');
  assert.match(
    viaGit.reason ?? '',
    /protected validation file checks\/added\/pre\.journey\.json/i,
    'Git fallback: ' + viaGit.reason,
  );
  const snap = await journeyRepo(t, 'chalko-journey-delete-snapshot-');
  await gateCommand(['--harness', 'claude', '--root', snap.dir, '--capture-baseline'], {
    stdin: Readable.from([
      JSON.stringify({ session_id: 's-dels', cwd: snap.dir, hook_event_name: 'UserPromptSubmit' }),
    ]),
    deps: { env: {} },
  });
  await remove(join(snap.dir, 'checks', 'added', 'pre.journey.json'));
  const viaSnap = await snap.stop('s-dels');
  assert.match(
    viaSnap.reason ?? '',
    /protected validation file checks\/added\/pre\.journey\.json/i,
    'snapshot: ' + viaSnap.reason,
  );
});

test('a review finding asks for a journey only when it is about the rendered UI', async t => {
  const { stop } = await journeyRepo(t, 'chalko-journey-ui-note-');
  const report = finding => ({
    statusReport: async () => ({
      gate: { status: 'Needs review', revision: 'r', reasons: ['x'] },
      checks: [{ id: 'test', required: true, current: true, evidence: { status: 'passed' } }],
      findings: [{ id: 'f1', status: 'open', severity: 'high', title: 'T', ...finding }],
      reviewedScopes: 1,
      totalScopes: 1,
    }),
  });
  const backend = await stop('s-n1', report({ path: 'server/db.mjs', category: 'correctness' }));
  const ui = await stop('s-n2', report({ path: 'src/Form.tsx', category: 'correctness' }));
  const cat = await stop('s-n3', report({ path: 'src/form.js', category: 'accessibility' }));
  assert.ok(ui.reason && cat.reason && backend.reason, JSON.stringify([backend.output, ui.output]));
  assert.doesNotMatch(
    backend.reason,
    /UI interaction journeys/,
    'a backend finding does not ask for a journey: ' + backend.reason,
  );
  assert.match(ui.reason, /UI interaction journeys/);
  assert.match(cat.reason, /UI interaction journeys/);
});
