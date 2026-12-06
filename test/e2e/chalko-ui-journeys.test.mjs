import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runUiCheck,
  parseUiConfig,
  browserUnavailable,
  builtInUiCheck,
  UI_CAPTURE_PACKET,
} from '../../scripts/chalko/ui-check.mjs';
import { runProductJourney } from '../../scripts/chalko/product-journeys.mjs';
import { discover } from '../../scripts/chalko/discovery.mjs';
import * as harness from '../../scripts/chalko/harness.mjs';
import { withVerdicts } from '../support/prior-verdicts.mjs';

/** A repair can mark a decimal-input defect as fixed while typing "1,5" in the running app still leaves "1", if the UI check only
 * renders each route and the repair prompt says defect fixes "need no journey". The built-in check runs checks/added/*.journey.json in the running app, journeys need no
 * separately configured check, and a repair is asked to add one journey per defect it fixes that a user triggers in the rendered UI. */
const chrome = browserUnavailable();
const PAGE =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Limits</title><body><main><h1>Limits</h1>' +
  '<label for="limit">Sugar limit</label><input id="limit"><button type="button" id="save">Save</button><p id="out">No limit</p>' +
  '<script>save.onclick=()=>{out.textContent="Limit: "+limit.value.replace(/,.*$/,"");};</script></main></body></html>';
const journey = (id, expected) => ({
  schema: 1,
  id,
  criterion: 'Typing a decimal limit keeps the decimal part',
  steps: [
    { action: 'fill', target: { selector: '#limit' }, value: '1,5' },
    { action: 'click', target: { role: 'button', name: 'Save' } },
    { action: 'assertText', target: { selector: '#out' }, expected },
  ],
});
async function site(t, journeys = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-journeys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), PAGE);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'limits', private: true }));
  if (Object.keys(journeys).length) {
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    for (const [id, expected] of Object.entries(journeys))
      await writeFile(join(root, 'checks', 'added', id + '.journey.json'), JSON.stringify(journey(id, expected)));
  }
  return root;
}

test('a journey may run against any local loopback preview, never another host', async () => {
  const page = {
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => ({ fill: async () => {}, innerText: async () => 'Limit: 1,5' }),
    getByRole: () => ({ click: async () => {} }),
  };
  for (const url of ['http://127.0.0.1:8095/', 'http://localhost:8095/', 'http://[::1]:8095/']) {
    const r = await runProductJourney(page, url, journey('decimal-limit', 'Limit: 1,5'));
    assert.equal(r.passed, true, url);
  }
  for (const url of ['http://example.com:8095/', 'https://localhost:8095/', 'http://localhost/'])
    await assert.rejects(
      () => runProductJourney(page, url, journey('decimal-limit', 'Limit: 1,5')),
      /fixed local preview/,
      url,
    );
});

test(
  'the built-in UI check runs added journeys in the running app and fails when one fails',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const root = await site(t, { 'decimal-kept': 'Limit: 1,5', 'decimal-dropped': 'Limit: 1' });
    const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    const byId = Object.fromEntries((result.interactionChecks ?? []).map(c => [c.id, c]));
    assert.equal(
      byId['decimal-dropped']?.passed,
      true,
      'the page drops the decimal, so this journey passes: ' + JSON.stringify(result.interactionChecks),
    );
    assert.equal(
      byId['decimal-kept']?.passed,
      false,
      'the decimal is lost in the running app, so the defect is visible',
    );
    assert.equal(result.passed, false, 'a failing journey fails the check');
    assert.match(result.text, /journey decimal-kept failed/i);
    const packet = JSON.parse(await readFile(join(root, UI_CAPTURE_PACKET), 'utf8'));
    assert.deepEqual(
      packet.interactionChecks.map(c => c.id).sort(),
      ['decimal-dropped', 'decimal-kept'],
      'the visual review receives the journey evidence',
    );
  },
);

test(
  'a passing journey keeps the check green; without journeys the check is unchanged',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const passing = await runUiCheck(await site(t, { 'decimal-dropped': 'Limit: 1' }), {
      config: parseUiConfig({ static: '.', viewports: [[800, 600]] }),
    });
    assert.equal(passing.passed, true, passing.text);
    assert.equal(passing.interactionChecks.length, 1);
    const none = await runUiCheck(await site(t), { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    assert.equal(none.passed, true, none.text);
    assert.deepEqual(none.interactionChecks, []);
  },
);

test('journey files need no separately configured check when the built-in UI check consumes them', async t => {
  const root = await site(t, { 'decimal-kept': 'Limit: 1,5' });
  const manifest = await discover(root);
  const ui = manifest.checks.find(c => c.id === 'chalko:ui');
  assert.ok(ui, 'the built-in UI check is registered');
  assert.equal(ui.journeys, true);
  assert.equal(typeof manifest.journeysHash, 'string');
  assert.equal(ui.journeysHash, manifest.journeysHash);
  assert.equal((await builtInUiCheck({ root, checks: [] }, {})).journeys, true);
});

test('a repair is asked for one named journey per UI defect it fixes, within the journey limit', () => {
  assert.equal(typeof harness.journeyBudgetText, 'function');
  const ui = { id: 'chalko:ui', journeys: true };
  const state = {
    manifest: {
      files: ['src/a.tsx', 'checks/added/ux-a.journey.json', 'checks/added/ux-b.journey.json'],
      checks: [ui],
    },
  };
  const batch = [
    { id: '5ecfacc3caf436c812ae', path: 'src/screens/preferences.tsx', origin: 'source' },
    { id: 'check:test', path: 'package.json' },
  ];
  const text = harness.journeyBudgetText(state, [], batch);
  assert.match(text, /checks\/added\/fix-5ecfacc3caf4\.journey\.json/, 'the journey file name is fixed per finding');
  assert.match(text, /at most 6/, 'two of eight journey files exist');
  assert.doesNotMatch(text, /defect fixes need no journey/);
  assert.doesNotMatch(text, /fix-check/, 'a failing-check finding gets no journey');
  const noUi = harness.journeyBudgetText({ manifest: { files: ['src/a.tsx'], checks: [] } }, [], batch);
  assert.doesNotMatch(noUi, /fix-5ecfacc3caf4/, 'without a journey-consuming check no journey is requested');
  const full = {
    manifest: { files: Array.from({ length: 8 }, (_, i) => 'checks/added/j' + i + '.journey.json'), checks: [ui] },
  };
  assert.match(harness.journeyBudgetText(full, [], batch), /add none/, 'no room left: no journey');
});

test('journeys this task added are editable later; journeys present at the start stay protected', () => {
  const state = {
    protectedBaseline: {
      files: { 'checks/added/old.journey.json': 'h' },
      addedTests: ['checks/added/old.journey.json'],
    },
  };
  assert.deepEqual(
    harness.ownAddedRegressions(state, [
      'checks/added/old.journey.json',
      'checks/added/fix-5ecfacc3caf4.journey.json',
      'src/a.tsx',
    ]),
    ['checks/added/fix-5ecfacc3caf4.journey.json'],
  );
});

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createTask } from '../../scripts/chalko/harness.mjs';
import { readVisualCapture } from '../../scripts/chalko/visual-phase.mjs';
import { harnessCheckEvidence } from '../support/sealed-evidence.mjs';
const sha = v => createHash('sha256').update(v).digest('hex');

test(
  'a journey-only failure reaches the visual review as a completed render that failed, not as missing evidence',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const root = await site(t, { 'decimal-kept': 'Limit: 1,5' });
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({ ui: { static: '.', viewports: [[800, 600]] }, visualReview: true }),
    );
    const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
    const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    assert.equal(result.passed, false);
    assert.ok(
      result.views.every(v => !v.problems.length),
      'the views themselves are clean',
    );
    const packet = JSON.parse(await readFile(join(root, UI_CAPTURE_PACKET), 'utf8'));
    assert.equal(packet.checkPassed, false, 'the packet says the check failed');
    const logRel = '.chalko/logs/chalko-ui.json',
      logBody = JSON.stringify({ checkId: 'chalko:ui', status: 'failed', exitCode: 1 });
    await mkdir(join(root, '.chalko', 'logs'), { recursive: true });
    await writeFile(join(root, logRel), logBody);
    const check = state.manifest.checks.find(c => c.id === 'chalko:ui');
    state.evidence.push(
      await harnessCheckEvidence(state, {
        checkId: 'chalko:ui',
        command: check.command,
        status: 'failed',
        exitCode: 1,
        revision: state.revision,
        endRevision: state.revision,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        log: logRel,
        logHash: sha(logBody),
        journeysHash: check.journeysHash,
        endJourneysHash: check.journeysHash,
      }),
    );
    const capture = await readVisualCapture(state, state.manifest, async () => true);
    assert.equal(capture.interactionChecks.length, 1);
    assert.equal(capture.interactionChecks[0].passed, false);
  },
);

test(
  'an invalid journey file fails the UI check closed with its reason',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const root = await site(t);
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    await writeFile(
      join(root, 'checks', 'added', 'broken.journey.json'),
      JSON.stringify({
        schema: 1,
        id: 'other-id',
        criterion: 'x',
        steps: [{ action: 'assertText', target: { selector: '#out' }, expected: 'x' }],
      }),
    );
    const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    assert.equal(result.passed, false);
    assert.match(result.error ?? '', /broken\.journey\.json.*ID must match its filename/);
  },
);

test(
  'a journey loads external images like the views do; an external data request is blocked, noted, and the assertions decide',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    );
    const other = createServer((req, res) => {
      if (req.url === '/p.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'access-control-allow-origin': '*' });
        res.end(png);
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end('{"limit":"2"}');
      }
    });
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => other.close(r)));
    const host = 'http://127.0.0.1:' + other.address().port;
    const root = await site(t);
    await writeFile(
      join(root, 'index.html'),
      PAGE.replace(
        '<h1>Limits</h1>',
        '<h1>Limits</h1><img src="' +
          host +
          '/p.png" alt="Logo" width="8" height="8"><button type="button" id="load">Load</button>',
      ).replace(
        '</script>',
        'load.onclick=async()=>{const r=await fetch("' +
          host +
          '/data.json").catch(()=>null);out.textContent=r?"Loaded":"Load failed";};</script>',
      ),
    );
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    await writeFile(
      join(root, 'checks', 'added', 'with-image.journey.json'),
      JSON.stringify(journey('with-image', 'Limit: 1')),
    );
    await writeFile(
      join(root, 'checks', 'added', 'external-data.journey.json'),
      JSON.stringify({
        schema: 1,
        id: 'external-data',
        criterion: 'Loading shows the saved limit',
        steps: [
          { action: 'click', target: { role: 'button', name: 'Load' } },
          { action: 'assertText', target: { selector: '#out' }, expected: 'Load failed' },
        ],
      }),
    );
    const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    const byId = Object.fromEntries(result.interactionChecks.map(c => [c.id, c]));
    assert.equal(
      byId['with-image'].passed,
      true,
      'an external image is allowed: ' + JSON.stringify(byId['with-image']),
    );
    assert.equal(
      byId['external-data'].passed,
      true,
      'the fetch is blocked, the app shows its offline state, and the journey asserts that: ' +
        JSON.stringify(byId['external-data']),
    );
    assert.ok(
      byId['external-data'].externalBlocked.some(b => b.includes('/data.json')),
      JSON.stringify(byId['external-data']),
    );
    assert.deepEqual(byId['external-data'].blockedRequests, []);
    assert.match(result.text, /Coverage limit: journeys made blocked request.*data.json/);
    assert.deepEqual(result.journeyStart, { route: '/', viewport: [800, 600] });
  },
);

test('defect journeys are asked only for source findings, alongside required improvement journeys, within the limit', () => {
  const ui = { id: 'chalko:ui', journeys: true };
  const state = {
    manifest: {
      files: ['checks/added/a.journey.json', 'checks/added/b.journey.json', 'checks/added/c.journey.json'],
      checks: [ui],
    },
  };
  const batch = [
    { id: 'aaaaaaaaaaaaaaaaaaaa', path: 'src/a.tsx', origin: 'source' },
    { id: 'bbbbbbbbbbbbbbbbbbbb', path: 'src/b.tsx', origin: 'uiux' },
    { id: 'cccccccccccccccccccc', path: 'src/c.tsx', origin: 'visual', improvementId: 'imp-1' },
  ];
  const text = harness.journeyBudgetText(state, [{ improvementCheckId: 'ux-new' }], batch);
  assert.match(text, /Required journey files: \["checks\/added\/ux-new\.journey\.json"\]/);
  assert.match(text, /fix-aaaaaaaaaaaa\.journey\.json/);
  assert.doesNotMatch(text, /fix-bbbb|fix-cccc/);
  assert.match(text, /at most 4 new file/, '8 − 3 existing − 1 required');
  assert.match(text, /id is the file name without \.journey\.json/);
});

// fill("1,5") sets the value at once and the field keeps it, so a fill journey can pass although typing "1," then "5" in the running
// app still loses the decimal. A "type" action presses keys one by one. In the built-in check a blocked outside read (such as a
// companion API on another local port) is a coverage note, as it is for the views, and the journey's own assertions decide; blocked
// writes and navigations still fail it.
const KEYED =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Keyed</title><body><main><h1>Keyed</h1>' +
  '<label for="limit">Sugar limit</label><input id="limit"><p id="mirror"></p><p id="api">waiting</p>' +
  '<script>setInterval(()=>{mirror.textContent="value:"+limit.value;},20);limit.addEventListener("input",()=>{if(/[,.]$/.test(limit.value))limit.value=limit.value.slice(0,-1);});' +
  'fetch("http://127.0.0.1:9/auth/me").then(()=>api.textContent="online",()=>api.textContent="offline");</script></main></body></html>';
test(
  'a type journey catches a defect that only shows when keys are pressed one by one; fill would hide it',
  { skip: chrome ?? false, timeout: 60000 },
  async t => {
    const root = await site(t);
    await writeFile(join(root, 'index.html'), KEYED);
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    for (const [id, action] of [
      ['typed', 'type'],
      ['filled', 'fill'],
    ])
      await writeFile(
        join(root, 'checks', 'added', id + '.journey.json'),
        JSON.stringify({
          schema: 1,
          id,
          criterion: 'The limit keeps 1,5',
          steps: [
            { action, target: { selector: '#limit' }, value: '1,5' },
            { action: 'assertText', target: { selector: '#mirror' }, expected: 'value:1,5' },
          ],
        }),
      );
    const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
    assert.ok(!result.error, result.error);
    const byId = Object.fromEntries(result.interactionChecks.map(c => [c.id, c]));
    assert.equal(
      byId.filled.passed,
      true,
      'fill sets the whole value at once and hides the defect: ' + JSON.stringify(byId.filled.steps),
    );
    assert.equal(byId.typed.passed, false, 'typing key by key shows the defect: ' + JSON.stringify(byId.typed.steps));
    assert.equal(byId.typed.steps.at(-1).actual, 'value:15', 'the comma was dropped while typing');
    assert.ok(
      byId.typed.externalBlocked?.some(b => b.includes('127.0.0.1:9/auth/me')),
      'the blocked API request is recorded: ' + JSON.stringify(byId.typed),
    );
    assert.deepEqual(
      byId.filled.blockedRequests,
      [],
      'in the built-in check a blocked outside request does not fail the journey',
    );
    assert.match(result.text, /journey typed failed/);
    assert.match(result.text, /Coverage limit: journeys made blocked request/);
  },
);
test('the journey plan accepts "type" with a value and rejects it without one', async () => {
  const { productJourney } = await import('../../scripts/chalko/product-journeys.mjs');
  const plan = productJourney({
    schema: 1,
    id: 'k',
    criterion: 'c',
    steps: [
      { action: 'type', target: { selector: '#a' }, value: '1,5' },
      { action: 'assertCount', target: { selector: '#a' }, expected: 1 },
    ],
  });
  assert.equal(plan.steps[0].action, 'type');
  assert.throws(
    () =>
      productJourney({
        schema: 1,
        id: 'k',
        criterion: 'c',
        steps: [
          { action: 'type', target: { selector: '#a' } },
          { action: 'assertCount', target: { selector: '#a' }, expected: 1 },
        ],
      }),
    /Invalid product journey input/,
  );
});
// Runs a fix task and reads the prompt the repair agent receives, rather than matching the harness source text.
test('a real repair is asked for a named defect journey, may add it, and a journey present at the start stays protected', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'index.html'), '<button id="save">Save</button>\n');
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  await writeFile(join(root, 'checks', 'added', 'pre.journey.json'), JSON.stringify(journey('pre', 'Limit: 1,5')));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'], journeys: true }] }),
  );
  const state = await harness.createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy: 'native',
    concurrency: 1,
    maxAgentCalls: 10,
  });
  assert.deepEqual(
    state.protectedBaseline.addedTests,
    ['checks/added/pre.journey.json'],
    "a journey present at the start is recorded as not the task's own",
  );
  const repairPrompts = [];
  await harness.runTask(state, {
    executeCheck: async c => ({
      command: c.command,
      status: 'passed',
      exitCode: 0,
      output: 'ok',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }),
    invokeAgent: async o => {
      if (!o.readOnly) {
        repairPrompts.push(o.prompt);
        const name = /checks\/added\/fix-[a-z0-9-]+\.journey\.json/.exec(o.prompt)?.[0];
        await writeFile(join(root, 'index.html'), '<button id="save" onclick="save()">Save</button>\n');
        if (name)
          await writeFile(
            join(root, name),
            JSON.stringify(journey(name.slice('checks/added/'.length, -'.journey.json'.length), 'Limit: 1,5')),
          );
        return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'fixed' };
      }
      if (!o.prompt.includes('Assigned paths: '))
        throw Error('unexpected call: ' + o.purpose + ' ' + o.prompt.slice(0, 200));
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const broken = !(await readFile(join(root, 'index.html'), 'utf8')).includes('onclick');
      return withVerdicts(o.prompt, {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({
          reviewedFiles: paths,
          findings:
            broken && paths.includes('index.html')
              ? [
                  {
                    path: 'index.html',
                    line: 1,
                    title: 'Save does nothing',
                    severity: 'high',
                    expected: 'Clicking Save stores the limit',
                    actual: 'No handler',
                    reproduction: ['Click Save'],
                    evidence: ['index.html:1'],
                  },
                ]
              : [],
        }),
      });
    },
  });
  assert.equal(repairPrompts.length, 1, state.stopReason);
  const prompt = repairPrompts[0];
  assert.match(prompt, /action:fill\|type\|select\|press\|reload\|click/);
  assert.match(prompt, /Use type for text a user types/);
  assert.match(
    prompt,
    /checks\/added\/fix-[a-z0-9-]+\.journey\.json/,
    'the defect in the batch is named as a journey to add',
  );
  assert.ok(
    state.manifest.files.some(f => /^checks\/added\/fix-[a-z0-9-]+\.journey\.json$/.test(f)),
    'the repair added the journey: ' + state.manifest.files,
  );
  assert.equal(
    state.status,
    'verified',
    'adding the requested journey is not a protected-quality edit: ' + state.stopReason,
  );
  assert.equal(state.pendingMutation, false);
});
// A delay between keystrokes gives a deferred field reset time to happen; faster input can hide the decimal bug (a reset about 60 ms
// after the partial "1," is missed at 30 ms per key but hit at a person's 120-150 ms). type must press keys at a human pace.
test('type presses keys one by one at a human pace (at least 100 ms per key)', async () => {
  const { TYPE_DELAY } = await import('../../scripts/chalko/product-journeys.mjs');
  assert.ok(
    Number.isInteger(TYPE_DELAY) && TYPE_DELAY >= 100,
    'a person types about 120 ms per key; faster typing can hide a deferred field reset: ' + TYPE_DELAY,
  );
  const calls = [];
  const locator = {
    fill: async v => calls.push(['fill', v]),
    pressSequentially: async (v, o) => calls.push(['press', v, o.delay]),
    innerText: async () => 'ok',
  };
  const page = {
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => locator,
    getByRole: () => locator,
  };
  const r = await runProductJourney(page, 'http://localhost:8095/', {
    schema: 1,
    id: 'k',
    criterion: 'c',
    steps: [
      { action: 'type', target: { selector: '#a' }, value: '1,5' },
      { action: 'assertText', target: { selector: '#b' }, expected: 'ok' },
    ],
  });
  assert.equal(r.passed, true);
  assert.deepEqual(
    calls,
    [
      ['fill', ''],
      ['press', '1,5', TYPE_DELAY],
    ],
    'the field is cleared, then the keys are pressed with the human delay',
  );
});
// Only outside reads become notes; writes and navigations still fail.
function routedPage(requests) {
  let handler;
  const locator = {
    click: async () => {
      for (const q of requests) await handler({ request: () => q, continue: async () => {}, abort: async () => {} });
    },
    innerText: async () => 'Saved',
  };
  return {
    route: async (_, h) => {
      handler = h;
    },
    unroute: async () => {},
    goto: async () => {},
    locator: () => locator,
    getByRole: () => locator,
  };
}
const req = (method, url, nav = false) => ({ method: () => method, url: () => url, isNavigationRequest: () => nav });
const saveJourney = {
  schema: 1,
  id: 'save',
  criterion: 'Saving shows Saved',
  steps: [
    { action: 'click', target: { selector: '#save' } },
    { action: 'assertText', target: { selector: '#out' }, expected: 'Saved' },
  ],
};
test('in the built-in check an outside read is a note, but an outside write or navigation still fails the journey', async () => {
  const opts = { allowRequest: () => false, blockedFails: false };
  const read = await runProductJourney(
    routedPage([req('GET', 'http://[::1]:8093/auth/me')]),
    'http://localhost:8095/',
    saveJourney,
    opts,
  );
  assert.equal(read.passed, true);
  assert.equal(read.externalBlocked.length, 1);
  assert.deepEqual(read.blockedRequests, []);
  const write = await runProductJourney(
    routedPage([req('POST', 'http://[::1]:8093/limits')]),
    'http://localhost:8095/',
    saveJourney,
    opts,
  );
  assert.equal(write.passed, false, 'the app shows Saved, but the save never left: ' + JSON.stringify(write));
  assert.match(write.blockedRequests[0], /POST/);
  const away = await runProductJourney(
    routedPage([req('GET', 'https://example.com/', true)]),
    'http://localhost:8095/',
    saveJourney,
    opts,
  );
  assert.equal(away.passed, false, 'a navigation that never happened cannot pass');
});
test('the benchmark keeps the strict default: any blocked request fails and nothing is only noted', async () => {
  const r = await runProductJourney(
    routedPage([req('GET', 'http://[::1]:8093/auth/me')]),
    'http://localhost:8095/',
    saveJourney,
  );
  assert.equal(r.passed, false);
  assert.deepEqual(r.blockedRequests, ['outside-local-preview']);
  assert.equal(r.externalBlocked, undefined);
});
test('type values are limited to 40 characters, and recorded blocked notes are validated', async () => {
  const { productJourney, productJourneyEvidence, MAX_TYPE_LENGTH } =
    await import('../../scripts/chalko/product-journeys.mjs');
  assert.equal(MAX_TYPE_LENGTH, 40);
  const plan = v => ({
    schema: 1,
    id: 'k',
    criterion: 'c',
    steps: [
      { action: 'type', target: { selector: '#a' }, value: v },
      { action: 'assertCount', target: { selector: '#a' }, expected: 1 },
    ],
  });
  assert.equal(productJourney(plan('x'.repeat(40))).steps[0].value.length, 40);
  assert.throws(() => productJourney(plan('x'.repeat(41))), /Invalid product journey input/);
  const p = productJourney(plan('1,5'));
  const record = extra => ({
    schema: 1,
    id: 'k',
    criterion: 'c',
    scenarioHash: p.scenarioHash,
    sourceRevision: 'r',
    passed: true,
    steps: [
      { action: 'type', target: { selector: '#a' }, passed: true },
      { action: 'assertCount', target: { selector: '#a' }, actual: 1, expected: 1, passed: true },
    ],
    blockedRequests: [],
    ...extra,
  });
  assert.equal(
    productJourneyEvidence(
      [p],
      [record({ externalBlocked: ['outside-local-preview: GET http://[::1]:8093/auth/me'] })],
      'r',
    ).length,
    1,
  );
  assert.throws(() => productJourneyEvidence([p], [record({ externalBlocked: 'not a list' })], 'r'), /Invalid|Stale/);
  assert.throws(
    () => productJourneyEvidence([p], [record({ externalBlocked: Array.from({ length: 21 }, () => 'x') })], 'r'),
    /Invalid|Stale/,
  );
});

// Advance a fake clock to exercise runner deadlines and limits without wall-clock waits.
function clockPage(clock, { typeMs = 0, requests = [] } = {}) {
  const calls = { goto: [], settle: [] };
  let handler;
  const locator = {
    fill: async () => {},
    pressSequentially: async () => {
      clock.t += typeMs;
    },
    click: async () => {
      for (const q of requests)
        await handler({
          request: () => q,
          continue: async () => {
            q.continued = true;
          },
          abort: async () => {
            q.aborted = true;
          },
        });
    },
    innerText: async () => 'ok',
  };
  return {
    calls,
    route: async (_, h) => {
      handler = h;
    },
    unroute: async () => {},
    goto: async (u, o) => {
      calls.goto.push(o);
    },
    waitForLoadState: async (s, o) => {
      calls.settle.push([s, o.timeout]);
    },
    locator: () => locator,
    getByRole: () => locator,
  };
}
const typePlan = {
  schema: 1,
  id: 't',
  criterion: 'c',
  steps: [
    { action: 'type', target: { selector: '#a' }, value: '12' },
    { action: 'type', target: { selector: '#a' }, value: '34' },
    { action: 'assertText', target: { selector: '#b' }, expected: 'ok' },
  ],
};
test('typing time does not count against the 10 s action budget, and the page waits for load and network idle', async () => {
  const clock = { t: 0 },
    page = clockPage(clock, { typeMs: 9000 });
  const r = await runProductJourney(page, 'http://127.0.0.1:4100/', typePlan, {
    sourceRevision: 'r',
    now: () => clock.t,
    navTimeoutMs: 7000,
    settleMs: 1500,
  });
  assert.equal(r.passed, true, '18 s of human-paced typing is not 18 s of actions: ' + JSON.stringify(r.steps));
  assert.deepEqual(page.calls.goto, [{ timeout: 7000, waitUntil: 'load' }], 'navTimeoutMs reaches the page load');
  assert.deepEqual(page.calls.settle, [['networkidle', 1500]], 'settleMs waits for network idle before the first step');
  const quick = clockPage({ t: 0 });
  await runProductJourney(quick, 'http://127.0.0.1:4100/', typePlan, { sourceRevision: 'r' });
  assert.deepEqual(quick.calls.settle, [], 'no settle wait unless asked');
});
test('the built-in check stops starting journeys after 60 s in all and loads only page assets from outside', async t => {
  const { runJourneys, JOURNEY_BUDGET } = await import('../../scripts/chalko/ui-check.mjs');
  assert.equal(JOURNEY_BUDGET, 60000);
  const root = await site(t, { 'a-first': 'Limit: 1', 'b-second': 'Limit: 1' });
  const clock = { t: 0 },
    req = (url, type) => ({
      url: () => url,
      method: () => 'GET',
      resourceType: () => type,
      isNavigationRequest: () => false,
    });
  const asset = req('https://cdn.example.com/app.css', 'stylesheet'),
    data = req('https://api.example.com/me', 'fetch');
  const page = clockPage(clock, { requests: [asset, data] });
  page.locator = () => ({
    fill: async () => {
      clock.t += 61000;
    },
    click: async () => {},
    innerText: async () => 'Limit: 1',
  });
  let pages = 0;
  const browser = {
    newContext: async () => ({
      routeWebSocket: async () => {},
      newPage: async () => {
        pages++;
        return page;
      },
      close: async () => {},
    }),
  };
  const result = { interactionChecks: [] };
  await runJourneys(
    browser,
    root,
    {
      origin: 'http://127.0.0.1:4100',
      allowedOrigins: new Set(['http://127.0.0.1:4100']),
      routes: ['/'],
      viewports: [[800, 600]],
      revision: 'r',
    },
    result,
    () => clock.t,
  );
  assert.equal(result.interactionChecks.length, 2);
  assert.equal(pages, 1, 'the second journey never opened a page');
  assert.equal(result.interactionChecks[0].passed, false);
  assert.match(result.interactionChecks[0].steps[0].reason, /journey_wall_clock: 30000 ms/);
  assert.match(
    result.interactionChecks[1].steps[0].reason,
    /journey_total_budget: 60000 ms/,
    'the second journey is not started after the first used the budget',
  );
  // Request policy: an outside stylesheet loads, an outside data read is blocked and only noted.
  const policy = clockPage({ t: 0 }, { requests: [asset, data] }),
    r2 = { interactionChecks: [] };
  const b2 = {
    newContext: async () => ({ routeWebSocket: async () => {}, newPage: async () => policy, close: async () => {} }),
  };
  const one = await site(t, { only: 'ok' });
  await runJourneys(
    b2,
    one,
    {
      origin: 'http://127.0.0.1:4100',
      allowedOrigins: new Set(['http://127.0.0.1:4100']),
      routes: ['/'],
      viewports: [[800, 600]],
      revision: 'r',
    },
    r2,
  );
  assert.equal(asset.continued, true, 'an outside stylesheet loads');
  assert.equal(data.aborted, true, 'an outside data read is blocked');
  assert.deepEqual(r2.interactionChecks[0].externalBlocked, ['outside-local-preview: GET https://api.example.com/me']);
});

test('the last journey receives only the time left in the shared UI check budget', async t => {
  const { runJourneys } = await import('../../scripts/chalko/ui-check.mjs');
  const root = await site(t, { first: 'Limit: 1', second: 'Limit: 1', third: 'Limit: 1' });
  const clock = { t: 0 };
  let pages = 0;
  const browser = {
    newContext: async () => ({
      routeWebSocket: async () => {},
      close: async () => {},
      newPage: async () => {
        const page = clockPage(clock);
        const stepTime = ++pages < 3 ? 29900 : 250;
        page.goto = async () => {
          clock.t += stepTime;
        };
        page.locator = () => ({ fill: async () => {}, innerText: async () => 'Limit: 1' });
        return page;
      },
    }),
  };
  const result = { interactionChecks: [] };
  await runJourneys(
    browser,
    root,
    {
      origin: 'http://127.0.0.1:4100',
      allowedOrigins: new Set(),
      routes: ['/'],
      viewports: [[800, 600]],
      revision: 'r',
    },
    result,
    () => clock.t,
  );
  assert.deepEqual(
    result.interactionChecks.map(journey => journey.passed),
    [true, true, false],
  );
  assert.match(result.interactionChecks[2].steps[0].reason, /journey_wall_clock: 200 ms/);
});

test('starting a journey near the shared cutoff does not move the absolute deadline', async t => {
  const { runJourneys } = await import('../../scripts/chalko/ui-check.mjs');
  const root = await site(t, { only: 'Limit: 1' });
  const clock = { t: 0 };
  let reads = 0;
  const now = () => {
    if (++reads === 4) clock.t = 59999;
    return clock.t;
  };
  const page = clockPage(clock);
  page.locator = () => ({
    fill: async () => {},
    innerText: async () => {
      clock.t = 60000;
      return 'Limit: 1';
    },
  });
  const browser = {
    newContext: async () => ({
      routeWebSocket: async () => {},
      close: async () => {},
      newPage: async () => {
        clock.t = 59997;
        return page;
      },
    }),
  };
  const result = { interactionChecks: [] };
  await runJourneys(
    browser,
    root,
    {
      origin: 'http://127.0.0.1:4100',
      allowedOrigins: new Set(),
      routes: ['/'],
      viewports: [[800, 600]],
      revision: 'r',
    },
    result,
    now,
  );
  assert.equal(result.interactionChecks[0].passed, false);
  assert.match(result.interactionChecks[0].steps.at(-1).reason, /journey_wall_clock/);
});
