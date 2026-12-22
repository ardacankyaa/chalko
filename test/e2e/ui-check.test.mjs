import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUiConfig } from '../../src/checks/ui/config.mjs';
import { runUiCheck } from '../../src/checks/ui/run.mjs';
import { pinConfig } from '../support/pin-config.mjs';
import { parseGateOptions } from '../../src/gate/options.mjs';
import { runStop } from '../../src/gate/hook.mjs';

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ui-e2e-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
const html = body =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title><style>body{font:16px sans-serif;margin:24px;color:#111;background:#fff}button,input{min-height:48px;min-width:48px;font:inherit}</style></head><body>' +
  body +
  '</body></html>';
const run = (root, ui) =>
  runUiCheck(root, {
    config: parseUiConfig({
      viewports: [
        [1280, 800],
        [390, 800],
      ],
      ...ui,
    }),
  });
const keys = result => [...new Set(result.views.flatMap(view => view.problems.map(problem => problem.key)))].sort();

test('a clean page passes and leaves its screenshots and details in .chalko/ui', async t => {
  const root = await project(t, { 'index.html': html('<main><h1>Orders</h1><p>All paid.</p></main>') });
  const result = await run(root, {});
  assert.equal(result.passed, true, result.text);
  assert.match(
    result.text,
    /Chalko UI check passed \(static \. at http:\/\/127\.0\.0\.1:\d+; 1 route\(s\) x 1280x800, 390x800\)/,
  );
  for (const view of result.views) assert.ok((await stat(join(root, view.screenshot))).size > 0);
  const saved = JSON.parse(await readFile(join(root, '.chalko/ui/ui-check.json'), 'utf8'));
  assert.equal(saved.passed, true);
  assert.equal(await readFile(join(root, '.chalko/.gitignore'), 'utf8'), '*\n');
});

test('a page that paints nothing is blank, whatever hidden elements it holds; a drawing alone is content', async t => {
  const blank = body => project(t, { 'index.html': html(body) });
  for (const body of [
    '<input type="hidden" name="token" value="x">',
    '<button style="display:none">Pay</button><img src="data:," alt="" style="visibility:hidden" width="40" height="40">' +
      '<div style="opacity:0"><svg width="40" height="40"><rect width="40" height="40"/></svg></div>' +
      '<input aria-label="search" style="position:absolute;left:-9999px">',
    // Text is in the DOM and in innerText, and a person sees none of it.
    '<main style="opacity:0"><h1>Orders</h1><p>All paid.</p></main><p style="position:absolute;left:-9999px">Skip</p>',
  ]) {
    const result = await run(await blank(body), { viewports: [[1280, 800]] });
    assert.equal(result.passed, false, body);
    assert.deepEqual(keys(result), ['blank'], body);
  }
  const drawn = await blank(
    '<canvas id="c" width="120" height="80"></canvas><script>document.getElementById("c").getContext("2d").fillRect(0, 0, 120, 80)</script>',
  );
  const result = await run(drawn, { viewports: [[1280, 800]] });
  assert.equal(result.views[0].blank, false, result.text);
});

test('rendered defects fail the check, and a loosened threshold is printed', async t => {
  const root = await project(t, {
    'index.html': html(
      '<h1>Orders</h1><div style="width:2400px">wide</div><img src="missing.png" width="20" height="20"><p style="color:#bbb">faint</p><script>console.error("boom"); null.x</script>',
    ),
  });
  const failed = await run(root, {});
  assert.equal(failed.passed, false);
  assert.deepEqual(keys(failed), [
    'consoleErrors',
    'contrast.belowAA',
    'failedRequests',
    'images.missingAlt',
    'overflow.horizontal',
    'pageErrors',
  ]);
  assert.match(
    failed.text,
    /failedRequests > 0 \(failed request to the app\) at \/@1280x800=1, \/@390x800=1: 404 GET \/missing\.png/,
  );
  assert.match(failed.text.split('\n').at(-1), /^Chalko UI check FAILED: 6 problem kind\(s\) in 2\/2 views/);
  const loose = await run(root, { thresholds: { 'contrast.belowAA': null } });
  assert.ok(!keys(loose).includes('contrast.belowAA'));
  assert.match(
    loose.text,
    /^Loosened by ui\.thresholds in chalko\.config\.json: contrast\.belowAA\.mobile not enforced/,
  );
});

test('a page longer than a reviewer takes is shot to 8000 px, and the view says so', async t => {
  const root = await project(t, { 'index.html': html('<h1>Feed</h1><div style="height:9000px">long</div>') });
  const result = await run(root, { viewports: [[390, 800]] });
  const [view] = result.views;
  const bytes = await readFile(join(root, view.screenshot));
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [390, 8000]);
  assert.match(
    view.coverageLimits.join(' '),
    /shows the first 8000 px of a \d+ px page; the rest is measured but not pictured\./,
  );
});

test('minFontSize counts the size a person sees, per viewport', async t => {
  const root = await project(t, {
    'index.html': html(
      '<h1>Plan</h1><p style="font-size:12px">Twelve</p><p style="font-size:20px;transform:scale(0.5);transform-origin:0 0">Scaled</p><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);font-size:8px">Screen reader</span><svg width="200" height="40" viewBox="0 0 400 80"><text x="0" y="40" font-size="20">Chart</text></svg>',
    ),
  });
  const result = await run(root, { minFontSize: { mobile: 14 } });
  const [desktop, mobile] = result.views;
  assert.deepEqual(desktop.problems, []);
  const small = mobile.problems.find(problem => problem.key === 'text.belowMinFont');
  assert.equal(small.value, 3, small.examples.join(' | '));
  assert.match(small.examples.join(' | '), /"Twelve" 12px.*"Scaled" 10px.*"Chart" 10px/);
  assert.match(result.text, /text below 14 px at \/@390x800=3/);
});

test('a rendered total must match the data it comes from', async t => {
  const root = await project(t, {
    'index.html': html(
      '<p>Total <span id="total">$1,000.30</span></p><p>Count <b id="count">3</b></p><p id="mobile-only" style="display:none">x</p>',
    ),
    'data/orders.json': '{"orders":[{"amount":0.1},{"amount":0.2},{"amount":1000}]}',
  });
  const assertion = extra => ({
    id: 'total',
    selector: '#total',
    source: 'data/orders.json',
    at: '/orders',
    aggregate: 'sum',
    field: 'amount',
    ...extra,
  });
  const good = await run(root, {
    assertions: [assertion(), assertion({ id: 'count', selector: '#count', aggregate: 'count', field: undefined })],
  });
  assert.equal(good.passed, true, good.text);
  await writeFile(
    join(root, 'data/orders.json'),
    '{"orders":[{"amount":0.1},{"amount":0.2},{"amount":1000},{"amount":5}]}',
  );
  const wrong = await run(root, {
    assertions: [
      assertion(),
      assertion({ id: 'hidden', selector: '#mobile-only', aggregate: 'count', field: undefined }),
      assertion({ id: 'away', route: '/cart' }),
    ],
  });
  assert.equal(wrong.passed, false);
  assert.match(
    wrong.text,
    /total \(#total\): expected 1005\.3 \(sum of amount in data\/orders\.json\/orders\), got 1000\.3/,
  );
  const all = wrong.views.flatMap(view => view.problems.flatMap(problem => problem.examples)).join('\n');
  assert.match(all, /hidden \(#mobile-only\): expected 4, but #mobile-only is not visible/);
  assert.match(all, /away: its route \/cart is not in ui\.routes/);
});

test('journeys play in the app; a failed step, an app error or a blocked write fails them', async t => {
  const root = await project(t, {
    'index.html': html(
      '<label>Qty <input id="qty"></label><button id="add">Add</button><output id="out">0</output><button id="send">Send</button><button id="crash">Crash</button>' +
        '<script>add.onclick=()=>{out.textContent=String(Number(out.textContent)+Number(qty.value||1))};' +
        'send.onclick=()=>fetch("https://api.example.test/orders",{method:"POST"}).catch(()=>{});crash.onclick=()=>{setTimeout(()=>{null.x},50)}</script>',
    ),
  });
  const qty = { action: 'type', target: { role: 'textbox', name: 'Qty' }, value: '2' };
  const add = { action: 'click', target: { role: 'button', name: 'Add' } };
  const out = expected => ({ action: 'assertText', target: { selector: '#out' }, expected });
  const result = await run(root, {
    journeys: [
      { id: 'adds', steps: [qty, add, out('2'), { action: 'reload' }, out('0')] },
      { id: 'wrong', viewport: [390, 800], steps: [add, out('5')] },
      { id: 'writes', steps: [{ action: 'click', target: { role: 'button', name: 'Send' } }, out('0')] },
      { id: 'crashes', steps: [{ action: 'click', target: { role: 'button', name: 'Crash' } }, out('0')] },
    ],
  });
  const byId = Object.fromEntries(result.journeys.map(journey => [journey.id, journey]));
  assert.equal(byId.adds.passed, true, JSON.stringify(byId.adds));
  assert.deepEqual(byId.wrong.viewport, [390, 800]);
  assert.match(result.text, /journey wrong failed: step 2 assertText: expected "5", got "1"/);
  assert.equal(byId.writes.passed, false);
  assert.match(byId.writes.blockedRequests[0], /^POST https:\/\/api\.example\.test\/orders/);
  assert.equal(byId.crashes.passed, false);
  assert.match(byId.crashes.runtimeErrors.join(' '), /page error/);
  assert.match(result.text.split('\n').at(-1), /3\/4 journey\(s\) failed/);
});

const freePort = () =>
  new Promise(done => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
const portFree = port =>
  new Promise(done => {
    const server = net.createServer().once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
const SERVER = `import http from 'node:http';
const page = '<!doctype html><html lang="en"><title>App</title><h1>' + process.argv[3] + '</h1></html>';
http.createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(page)).listen(Number(process.argv[2]), '127.0.0.1');`;

test('a configured server is started, rendered and stopped; one already answering is refused', async t => {
  const root = await project(t, { 'server.mjs': SERVER });
  const port = await freePort();
  const ui = {
    url: 'http://127.0.0.1:' + port + '/',
    start: ['node', 'server.mjs', String(port), 'Started'],
    viewports: [[1280, 800]],
  };
  const result = await runUiCheck(root, { config: parseUiConfig(ui) });
  assert.equal(result.passed, true, result.text);
  assert.match(result.target, /^server http:\/\/127\.0\.0\.1:\d+ \(ui\.start\)$/);
  assert.equal(await portFree(port), true, 'the started server is stopped');
  const other = net
    .createServer(socket => socket.end('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n'))
    .listen(port, '127.0.0.1');
  t.after(() => other.close());
  const refused = await runUiCheck(root, { config: parseUiConfig(ui) });
  assert.match(refused.text, /Something already answers at http:\/\/127\.0\.0\.1:\d+ before ui\.start ran/);
});

test('the gate runs the built-in check and sends its findings back to the agent', async t => {
  const root = await project(t, {
    'index.html': html('<h1>Orders</h1><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="20" height="20">'),
    'chalko.config.json': JSON.stringify({ ui: { viewports: [[1280, 800]] } }),
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  await pinConfig(root);
  const { options } = parseGateOptions(['--harness', 'claude', '--trust-checks', '--allow-untested']);
  const outcome = await runStop({
    harness: 'claude',
    input: { hook_event_name: 'Stop', cwd: root, session_id: 's' },
    root: null,
    options,
  });
  assert.equal(outcome.kind, 'continue');
  assert.match(outcome.output.reason, /Check chalko:ui failed/);
  assert.match(outcome.output.reason, /images\.missingAlt > 0 \(images without alt text\) at \/@1280x800=1/);
});
