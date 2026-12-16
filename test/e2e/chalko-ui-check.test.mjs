import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import {
  parseUiConfig,
  thresholdsFrom,
  discoverUiTarget,
  buildTimeReferences,
  resolveStaticFile,
  startStaticServer,
  evaluateView,
  formatReport,
  runUiCheck,
  builtInUiCheck,
  browserUnavailable,
  chromeExecutable,
  UI_CHECK_ID,
  DEFAULT_THRESHOLDS,
} from '../../scripts/chalko/ui-check.mjs';
import { uiContinuationDetail } from '../../scripts/chalko/check-output.mjs';
import { createTask, discover } from '../../scripts/chalko/harness.mjs';
import { runGate } from '../../scripts/chalko/gate.mjs';
import { capturePromptBaseline, validatorInventory } from '../../scripts/chalko/gate-validators.mjs';
// Synthetic fixtures only; real Chrome runs on local static pages and a local node server, never on participant evidence.
const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko ui '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const put = async (root, files) => {
  for (const [n, c] of Object.entries(files)) {
    await mkdir(join(root, n, '..'), { recursive: true });
    await writeFile(join(root, n), c);
  }
};
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const page = ({ low = '#bbb', alt = '', shift = '-40px', error = true } = {}) => ({
  'index.html': `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Seed</title><link rel="stylesheet" href="/style.css"><script type="module" src="/app.mjs"></script><main><h1>Orders</h1><p class="low">Helper note for the order list</p><img src="/logo.png" width="40" height="40"${alt}><div class="row"><button id="save">Save order</button><button id="cancel">Cancel</button></div></main></html>`,
  'style.css': `body{margin:0;padding:16px;font:16px/1.5 system-ui;color:#111;background:#fff}.low{color:${low}}button{font:inherit;padding:12px 20px;border:1px solid #111;background:#eee;color:#111}.row button+button{margin-left:${shift}}`,
  'app.mjs': `import {label} from './src/lib.mjs';document.querySelector('h1').dataset.ready=label;${error ? "console.error('seeded console error');" : ''}`,
  'src/lib.mjs': `export const label='ok';`,
  'logo.png': PNG,
});
const freePort = () =>
  new Promise(r => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const gone = async pid => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
  return !alive(pid);
};
const chrome = browserUnavailable();

test(
  'presentation fit measures clipped and small text in the captured frame',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    const slide = fixed => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body,h1{margin:0;font:16px system-ui}.wrapper{width:${fixed ? 360 : 140}px;overflow:clip}
      #slide{width:330px;height:100px;position:relative;overflow:hidden}
      #result{position:absolute;top:${fixed ? 55 : 92}px;margin:0}
      #legend{display:contents;font-size:${fixed ? 14 : 5}px}
      #inline{overflow:hidden}#outer{position:absolute;left:160px;top:33px}</style>
      <div class="wrapper"><main id="slide"><h1>Main result</h1><div id="legend">Units sold</div>
      <span id="inline">Today</span><span id="outer">Label</span><p id="result">Revenue</p></main></div>`;
    await put(root, { 'index.html': slide(false) });
    assert.throws(() => parseUiConfig({ sections: [{ id: 'slide', selector: '#slide', fit: 'yes' }] }), /fit/);
    const cfg = parseUiConfig({
      viewports: [[390, 650]],
      sections: [{ id: 'slide', selector: '#slide', fit: true }],
    });
    const failed = await runUiCheck(root, { config: cfg });
    assert.equal(failed.passed, false);
    assert.ok(failed.sectionViews[0].screenshot);
    const findings = failed.sectionViews[0].renderedFindings;
    assert.ok(
      findings.some(f => f.key === 'slides.clippedText' && f.selector === '#result'),
      JSON.stringify(findings),
    );
    assert.ok(
      findings.some(f => f.key === 'slides.smallText' && f.selector === '#legend'),
      JSON.stringify(findings),
    );
    assert.ok(findings.some(f => f.key === 'slides.clippedText' && f.selector === '#outer'));
    assert.ok(!findings.some(f => f.selector === '#inline'));
    assert.match(failed.text, /UI finding: .*\[index\.html\] #result .*outside slide/);
    await writeFile(join(root, 'index.html'), slide(true));
    const fixed = await runUiCheck(root, { config: cfg });
    assert.equal(fixed.passed, true, fixed.text);
    assert.deepEqual(fixed.sectionViews[0].renderedFindings, []);
  },
);

test(
  'the Stop hook reports a wrong rendered total from protected source rows and passes once fixed',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    const report = value =>
      '<!doctype html><html lang="tr"><meta charset="utf-8"><main><h1>Gelir raporu</h1><p>Toplam <strong id="total">' +
      value +
      '</strong></p></main>';
    const source = 'tests/fixtures/orders.json';
    const rows = JSON.stringify([{ net: '0.10' }, { net: 2 }, { net: '1.20' }]);
    await put(root, {
      'index.html': report('3,31'),
      [source]: rows,
      'chalko.config.json': JSON.stringify({
        ui: {
          viewports: [[800, 650]],
          reportTotals: [{ id: 'net-total', route: '/', selector: '#total', source, field: 'net', locale: 'tr-TR' }],
        },
      }),
    });
    await capturePromptBaseline('claude', root, {
      cwd: root,
      session_id: 'report-sum',
      hook_event_name: 'UserPromptSubmit',
    });
    const stop = active =>
      runGate({
        harness: 'claude',
        input: { session_id: 'report-sum', cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
        root,
        options: { trustChecks: true, checksOnly: true, requireTests: false },
        deps: { env: {} },
      });
    const first = await stop(false);
    assert.equal(first.output.decision, 'block', JSON.stringify(first));
    assert.match(first.reason, /\[index\.html\] #total/);
    assert.match(first.reason, /expected 3\.3 .*tests\/fixtures\/orders\.json.*net.*got 3,31/);
    const evidence = async () => JSON.parse(await readFile(join(root, '.chalko/ui/ui-check.json'), 'utf8'));
    const row = (await evidence()).views[0].reportTotals[0];
    assert.deepEqual([row.passed, row.expected, row.actual], [false, '3.3', '3.31']);
    assert.match(row.sourceHash, /^[a-f0-9]{64}$/);
    const protectedInputs = await validatorInventory(await discover(root));
    assert.ok(protectedInputs.paths.includes(source));

    await writeFile(join(root, source), JSON.stringify([{ net: '3.31' }]));
    const tampered = await stop(true);
    assert.equal(tampered.output.decision, 'block');
    assert.match(tampered.reason, /protected validation file.*tests\/fixtures\/orders\.json/i);

    await writeFile(join(root, source), rows);
    await writeFile(join(root, 'index.html'), report('3,30'));
    const second = await stop(true);
    assert.notEqual(second.output.decision, 'block', JSON.stringify(second));
    assert.match(second.message, /1\/1 required checks pass/);
    const fixed = (await evidence()).views[0].reportTotals[0];
    assert.deepEqual(
      [fixed.passed, fixed.expected, fixed.actual, fixed.sourceHash],
      [true, '3.3', '3.3', row.sourceHash],
    );
  },
);

test(
  'legacy report policy rejects rounded source literals, wrong routes and invisible values',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    const source = 'rows.json';
    const page = text => '<!doctype html><main><p id="total">' + text + '</p></main>';
    await put(root, {
      'index.html': page('1'),
      [source]: '[{"net":1.0000000000000001}]',
      'chalko.config.json': JSON.stringify({
        ui: {
          viewports: [[800, 650]],
          reportTotals: [{ id: 'sum', selector: '#total', source, field: 'net' }],
        },
      }),
    });
    const run = async () => (await runUiCheck(root)).views[0].reportTotals[0];
    assert.match((await run()).detail, /row 1 field net must be a safe integer/);
    await writeFile(join(root, source), '[{"net":1}]');
    await writeFile(join(root, 'index.html'), page('1').replace('id="total"', 'id="total" style="color:transparent"'));
    assert.match((await run()).detail, /total text is hidden or clipped/);
    await writeFile(join(root, 'index.html'), page('1') + '<script>history.replaceState(null,"","/other")</script>');
    assert.match((await run()).detail, /left the declared report route/);
  },
);

test(
  'rendered defects carry the selector, measurement and static entry into the report',
  { skip: chrome ?? false },
  async t => {
    const root = await dir(t);
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="teal"/></svg>';
    const landing = (
      fixed = false,
    ) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{margin:0} header{position:sticky;top:0;background:white;height:60px;z-index:1}
    section{min-height:1100px;${fixed ? 'scroll-margin-top:60px' : ''}}
    svg{width:100%;height:60px} img{width:100px;height:100px;object-fit:${fixed ? 'contain' : 'cover'}}
    #scroller{display:flex;align-items:${fixed ? 'safe center' : 'center'};overflow-y:auto;height:120px}
    #scroller div{height:400px}
    .product-image{width:100px;height:100px;background-size:${fixed ? 'contain' : 'cover'};background-repeat:no-repeat}
    #bagel{background-image:url(/bagel.svg);background-position:left}
    #bun{background-image:url(/${fixed ? 'bun' : 'bagel'}.svg);background-position:right}</style>
    <header><a href="#menu">Menu</a></header>
    <svg viewBox="0 0 390 60"><text id="legend" x="10" y="25" font-size="${fixed ? 16 : 6}">Sales</text></svg>
    <div data-product-card><h2>Rye bread</h2><img id="rye" src="/bread.svg" alt="Rye bread"></div>
    <div data-product-card><h2>Focaccia</h2><img id="focaccia" src="/${fixed ? 'focaccia' : 'bread'}.svg" alt="Focaccia"></div>
    <div data-product-card><h2>Rolls</h2><img id="rolls" src="/${fixed ? 'focaccia' : 'missing'}.svg" alt="Rolls"></div>
    <div class="product-grid"><article><h3>Bagel</h3><div class="product-image" id="bagel"></div></article>
    <article><h3>Bun</h3><div class="product-image" id="bun"></div></article></div>
    <div id="scroller"><div>Full contents</div></div><section id="menu"><h2>Menu</h2></section>`;
    await put(root, {
      'index.html': landing(),
      'bread.svg': image,
      'focaccia.svg': image,
      'bagel.svg': image,
      'bun.svg': image,
    });
    const cfg = parseUiConfig({ viewports: [[390, 650]] });
    const input = await runUiCheck(root, { config: cfg });
    assert.equal(input.views[0].sourceFile, 'index.html');
    const findings = input.views[0].renderedFindings;
    for (const [key, selector] of [
      ['svg.textHeight', '#legend'],
      ['products.reusedImage', '#focaccia'],
      ['products.croppedImage', '#rye'],
      ['products.brokenImage', '#rolls'],
      ['anchors.stickyOverlap', '#menu'],
      ['scroll.centerClipping', '#scroller'],
      ['products.reusedImage', '#bun'],
      ['products.croppedImage', '#bagel'],
    ])
      assert.ok(
        findings.some(f => f.key === key && f.selector === selector),
        JSON.stringify(findings),
      );
    assert.match(input.text, /UI finding: .*index\.html.*#legend.*px.*9px/);
    const gate = uiContinuationDetail(input.text);
    assert.match(gate, /index\.html.*#legend.*px.*9px/);
    assert.match(gate, /index\.html.*#menu.*(?:59\.\d|60)px after hash alignment/);
    await put(root, {
      'index.html': landing(true).replace('id="rolls" src="/focaccia.svg"', 'id="rolls" src="/rolls.svg"'),
      'rolls.svg': image,
    });
    const fixed = await runUiCheck(root, { config: cfg });
    assert.deepEqual(fixed.views[0].renderedFindings, []);
  },
);

test(
  'automated smoke exercises view switches and guards form submission and background requests',
  { skip: chrome ?? false },
  async t => {
    const root = await dir(t);
    await put(root, {
      'index.html': `<!doctype html><main>
    <div role="tablist"><button type="button" role="tab" aria-selected="true">Overview</button>
    <button type="button" role="tab" aria-selected="false" aria-controls="report" id="switch">Report</button></div>
    <div role="tabpanel" id="report" hidden>Report data</div>
    <button type="button" aria-controls="list" id="filter">Filter</button><p id="list">All results</p>
    <button type="button" data-chalko-smoke="board" id="start">Start game</button><canvas id="board" hidden></canvas>
    <button type="button" data-chalko-smoke="delayed-panel" id="delayed">Show details</button><p id="delayed-panel" hidden>Details</p>
    <button type="button" data-chalko-smoke="zero-size" id="zero">Zero size</button><p id="zero-size" style="width:0;height:0" hidden></p>
    <form action="/submit"><button id="send" onclick="throw Error('must not click send')">Send</button>
    <input type="submit" id="submit-tab" role="tab" aria-selected="false" aria-controls="report" value="Submit tab">
    <button id="next" type="button" data-chalko-smoke>Next step</button></form>
    <script>
      document.querySelector('#switch').onclick=()=>{document.querySelector('#report').hidden=false;throw Error('broken report');};
      document.querySelector('form').onsubmit=()=>{throw Error('must not run submit handler');};
      document.querySelector('#next').onclick=()=>{document.querySelector('form').requestSubmit();fetch('/mutation',{method:'POST'}).catch(()=>{});};
      document.querySelector('#filter').onclick=()=>{document.querySelector('#list').textContent='Filtered results';document.body.style.width='1200px';navigator.sendBeacon('/analytics','sample');};
      document.querySelector('#delayed').onclick=()=>setTimeout(()=>{document.querySelector('#delayed-panel').hidden=false;}, 350);
      document.querySelector('#zero').onclick=()=>{document.querySelector('#zero-size').hidden=false;};
    </script></main>`,
    });
    const result = await runUiCheck(root, { config: parseUiConfig({ viewports: [[800, 650]] }) });
    assert.equal(result.passed, false);
    assert.ok(
      result.smokeChecks.some(
        c => c.selector === '#switch' && c.status === 'failed' && c.details.some(d => d.includes('broken report')),
      ),
    );
    assert.ok(
      result.smokeChecks.some(
        c => c.selector === '#start' && c.status === 'failed' && c.details.some(d => d.includes('no observable')),
      ),
    );
    assert.ok(
      result.smokeChecks.some(
        c =>
          c.selector === '#next' &&
          c.status === 'inconclusive' &&
          c.details.some(d => d.includes('form submission') && d.includes('POST /mutation')),
      ),
    );
    const filter = result.smokeChecks.find(c => c.selector === '#filter');
    assert.equal(filter?.status, 'failed');
    assert.ok(filter.details.some(d => d.includes('overflow increased from 0px')));
    assert.ok(filter.details.some(d => d.includes('blocked POST /analytics')));
    assert.ok(result.smokeChecks.some(c => c.selector === '#delayed' && c.status === 'passed'));
    assert.ok(result.smokeChecks.some(c => c.selector === '#zero' && c.status === 'failed'));
    assert.ok(!result.smokeChecks.some(c => c.selector === '#send' || c.selector === '#submit-tab'));
    assert.ok(!result.smokeChecks.some(c => c.details.some(d => d.includes('must not run submit handler'))));
  },
);

test('missing preview scripts are not classified as dead controls', { skip: chrome ?? false }, async t => {
  const root = await dir(t);
  await put(root, {
    'index.html':
      '<!doctype html><main><button type="button" data-chalko-smoke="result">Show</button><p id="result" hidden>Result</p></main><script src="/missing.js"></script>',
  });
  const result = await runUiCheck(root, { config: parseUiConfig({ viewports: [[800, 650]] }) });
  assert.equal(result.smokeChecks[0]?.status, 'inconclusive');
  assert.match(result.smokeChecks[0].details[0], /preview dependencies blocked or failed: script/);
  assert.ok(result.views[0].failedRequests.includes('404 GET /missing.js'));
});

test('ui config is validated strictly; loopback only, explicit opt-out, unknown keys refused', () => {
  assert.equal(parseUiConfig(undefined), null);
  assert.equal(parseUiConfig(false), false);
  const c = parseUiConfig({
    url: 'http://127.0.0.1:5173/app',
    start: ['npm', 'run', 'dev'],
    readyPath: '/',
    routes: ['/', '/settings'],
    viewports: [[1280, 800]],
  });
  assert.deepEqual(
    [c.url, c.start, c.routes, c.viewports],
    ['http://127.0.0.1:5173/app', ['npm', 'run', 'dev'], ['/', '/settings'], [[1280, 800]]],
  );
  for (const bad of [
    true,
    [],
    { url: 'http://example.com:80/' },
    { url: 'http://127.0.0.1/' },
    { url: 'file:///x' },
    { start: ['node', 's.mjs'] },
    { url: 'http://127.0.0.1:1/', start: [] },
    { routes: ['x'] },
    { routes: ['//evil'] },
    { viewports: [[10, 10]] },
    { static: '../out' },
    { static: '.git' },
    { static: 'dist', url: 'http://127.0.0.1:3/' },
    { bogus: 1 },
    { thresholds: { 'overlap.area': -1 } },
    { thresholds: { nope: 0 } },
    { thresholds: { 'targets.below24': { tablet: 0 } } },
    { url: 'http://127.0.0.1:3/', startTimeoutMs: 5000 },
  ])
    assert.throws(() => parseUiConfig(bad), /Invalid ui config/, JSON.stringify(bad));
});
test('thresholds default strict, tightening is silent, every loosening is listed', () => {
  const d = thresholdsFrom();
  assert.deepEqual(d.loosened, []);
  assert.deepEqual(d.effective['targets.below24'], { mobile: 0, desktop: null });
  assert.deepEqual(d.effective['overlap.area'], { mobile: 0, desktop: 0 });
  assert.equal(Object.keys(DEFAULT_THRESHOLDS).length, 12);
  const t = thresholdsFrom({
    'targets.below44': { mobile: 0 },
    'overlap.area': 4,
    'contrast.belowAA': null,
    'targets.below24': { desktop: 0 },
  });
  assert.deepEqual(t.effective['targets.below44'], { mobile: 0, desktop: null });
  assert.deepEqual(t.effective['targets.below24'], { mobile: 0, desktop: 0 });
  assert.deepEqual(t.loosened, [
    'overlap.area.mobile max 4 (default max 0)',
    'overlap.area.desktop max 4 (default max 0)',
    'contrast.belowAA.mobile not enforced (default max 0)',
    'contrast.belowAA.desktop not enforced (default max 0)',
  ]);
});
test('target discovery: configured server, static dir, zero-config root index.html, build-time entry and opt-out', async t => {
  const root = await dir(t);
  assert.deepEqual(await discoverUiTarget(root, null), { kind: 'none', reason: 'no root index.html and no ui config' });
  await put(root, {
    'index.html':
      '<!doctype html><script type="module" src="/app.mjs"></script><link rel="stylesheet" href="https://cdn.example/x.css">',
    'public/index.html': '<p>x</p>',
  });
  assert.equal((await discoverUiTarget(root, null)).kind, 'static');
  assert.deepEqual((await discoverUiTarget(root, null)).routes, ['/']);
  assert.equal(
    (await discoverUiTarget(root, parseUiConfig({ static: 'public', routes: ['/', '/a.html'] }))).dir,
    join(root, 'public'),
  );
  assert.match((await discoverUiTarget(root, parseUiConfig({ static: 'missing' }))).reason, /no index.html/);
  assert.match((await discoverUiTarget(root, false)).reason, /ui:false/);
  const s = await discoverUiTarget(
    root,
    parseUiConfig({ url: 'http://127.0.0.1:4100/dash?x=1', start: ['node', 's.mjs'] }),
  );
  assert.deepEqual(
    [s.kind, s.origin, s.readyPath, s.routes, s.start],
    ['server', 'http://127.0.0.1:4100', '/dash', ['/dash?x=1'], ['node', 's.mjs']],
  );
  assert.deepEqual(
    buildTimeReferences(
      '<script type="module" src="/src/main.tsx"></script><link href="./a.scss" rel="stylesheet"><script src="https://x/y.ts"></script><script src="/ok.js"></script>',
    ),
    ['/src/main.tsx', './a.scss'],
  );
  await writeFile(join(root, 'index.html'), '<div id="root"></div><script type="module" src="/src/main.tsx"></script>');
  const vite = await discoverUiTarget(root, null);
  assert.equal(vite.kind, 'none');
  assert.match(vite.reason, /build-time sources \(\/src\/main\.tsx\); configure ui\.url and ui\.start/);
});
test('built-in check joins discovery only with a UI target and never replaces a configured runtime-ui check', async t => {
  const root = await dir(t);
  await put(root, page());
  const state = await createTask(root, 'audit', {});
  const check = state.manifest.checks.find(c => c.id === UI_CHECK_ID);
  assert.ok(check && check.required && check.builtIn);
  assert.equal(check.command[0], 'node');
  assert.match(check.command[1], /scripts\/chalko\/ui-check\.mjs$/);
  assert.deepEqual(check.command.slice(2), ['--root', '.']);
  assert.equal(check.cwd, state.root, '"." resolves against the project root the check runs in');
  assert.equal(
    await builtInUiCheck({ root, checks: [{ id: 'runtime-ui', command: ['node', 'qa/ui.mjs'] }] }, {}),
    null,
  );
  assert.equal(await builtInUiCheck({ root, checks: [] }, { ui: false }), null);
  await assert.rejects(
    builtInUiCheck({ root, checks: [] }, { ui: { url: 'http://example.com:1/' } }),
    /Invalid ui config/,
  );
  const empty = await dir(t);
  await writeFile(join(empty, 'main.js'), 'export{};\n');
  assert.equal(
    (await createTask(empty, 'audit', {})).manifest.checks.some(c => c.id === UI_CHECK_ID),
    false,
  );
});
test('static resolution refuses dotfiles, traversal, sensitive names, unknown types, symlinks, junctions and hard links', async t => {
  const root = await dir(t),
    outside = await dir(t);
  await put(root, {
    'index.html': '<p>x</p>',
    'app.mjs': 'export{}',
    '.env': 'K=1',
    '.git/config': '[core]',
    '.chalko/task.json': '{}',
    'secrets.json': '{}',
    'notes.md': 'x',
    'src/main.ts': 'x',
    'sub/index.html': '<p>s</p>',
    'big.js': Buffer.alloc(8 * 1024 * 1024 + 1),
  });
  await put(outside, { 'index.html': '<p>outside</p>', 'leak.js': 'x' });
  const hit = async p => {
    const r = await resolveStaticFile(root, p);
    return r?.file ? r.type : r?.redirect ? 'redirect ' + r.redirect : r?.tooLarge ? 'too large' : null;
  };
  assert.equal(await hit('/'), 'text/html; charset=utf-8');
  assert.equal(await hit('/app.mjs?v=1'), 'text/javascript; charset=utf-8');
  assert.equal(await hit('/sub'), 'redirect /sub/');
  assert.equal(await hit('/sub/'), 'text/html; charset=utf-8');
  assert.equal(await hit('/big.js'), 'too large');
  for (const p of [
    '/.env',
    '/.git/config',
    '/.chalko/task.json',
    '/%2egit/config',
    '/../x',
    '/%2e%2e/x',
    '/sub/..%2f..%2fx',
    '/a%5c..%5cindex.html',
    '/secrets.json',
    '/notes.md',
    '/src/main.ts',
    '/missing.js',
    '/C:/x',
    '/%00',
    '/%E0%A4%A',
  ])
    assert.equal(await hit(p), null, p);
  await symlink(outside, join(root, 'linked'), 'junction');
  assert.equal(await hit('/linked/index.html'), null);
  assert.equal(await hit('/linked/'), null);
  await link(join(outside, 'leak.js'), join(root, 'hard.js'));
  assert.equal(await hit('/hard.js'), null);
  try {
    await symlink(join(outside, 'leak.js'), join(root, 'soft.js'), 'file');
    assert.equal(await hit('/soft.js'), null);
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    t.diagnostic('file symlink not creatable here (EPERM); junction and hard link covered');
  }
});
test('static server is read-only, host-pinned and serves module MIME types with nosniff', async t => {
  const root = await dir(t);
  await put(root, { 'index.html': '<p>x</p>', 'app.mjs': 'export{}', '.env': 'K=1' });
  const s = await startStaticServer(root);
  t.after(() => s.close());
  const js = await fetch(s.origin + '/app.mjs');
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(js.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(s.origin + '/.env')).status, 404);
  assert.equal((await fetch(s.origin + '/favicon.ico')).status, 204);
  assert.equal((await fetch(s.origin + '/index.html', { method: 'POST', body: 'x' })).status, 405);
  const host = await new Promise(r => {
    const c = net.connect(+new URL(s.origin).port, '127.0.0.1', () =>
      c.end('GET / HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n'),
    );
    let d = '';
    c.on('data', x => (d += x));
    c.on('end', () => r(d));
  });
  assert.match(host, /^HTTP\/1\.1 421/);
});
test('threshold evaluation: mobile-only targets, unmeasured metrics fail, load errors fail', () => {
  const m = {
    'overflow.horizontal': 0,
    'overlap.area': 0,
    'controls.unnamed': 0,
    'images.missingAlt': 0,
    'contrast.belowAA': 0,
    'focus.noIndicator': 0,
    'targets.below24': 2,
    'targets.below44': 3,
  };
  const v = (w, o = {}) => ({
    viewport: [w, 800],
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    blank: false,
    metrics: { ...m, ...o },
    examples: { 'targets.below24': ['button#x 20px'] },
  });
  assert.deepEqual(evaluateView(v(1440)), []);
  assert.deepEqual(evaluateView(v(390)), [{ key: 'targets.below24', value: 2, max: 0, examples: ['button#x 20px'] }]);
  assert.deepEqual(
    evaluateView({ ...v(1440), metrics: { ...m, 'contrast.belowAA': undefined } }).map(p => [p.key, p.value]),
    [['contrast.belowAA', null]],
  );
  assert.deepEqual(
    evaluateView({ ...v(1440), blank: undefined }).map(p => p.key),
    ['blank'],
  );
  assert.deepEqual(
    evaluateView({ ...v(1440), pageErrors: ['boom'], failedRequests: ['404 GET /x.js'] }).map(p => p.key),
    ['pageErrors', 'failedRequests'],
  );
  assert.deepEqual(evaluateView({ viewport: [390, 800], error: 'net::ERR_CONNECTION_REFUSED' }), [
    { key: 'load', value: null, max: 0, examples: ['net::ERR_CONNECTION_REFUSED'] },
  ]);
  assert.deepEqual(evaluateView(v(390), thresholdsFrom({ 'targets.below24': 2 }).effective), []);
});
test('report output: one line per problem, grouped compact tail within the gate tail budget, loosening always shown', () => {
  const view = (w, problems) => ({ route: '/', viewport: [w, 900], problems });
  const p = [
    {
      key: 'overlap.area',
      value: 1142.25,
      max: 0,
      examples: ['button#add "Add item" x button#clear "Clear order" 1142.25px2'],
    },
    { key: 'consoleErrors', value: 1, max: 0, examples: ['seeded console error (/app.mjs)'] },
  ];
  const text = formatReport({
    target: 'static . via http://127.0.0.1:1',
    routes: ['/'],
    viewports: [
      [1440, 900],
      [390, 900],
    ],
    views: [view(1440, p), view(390, p.slice(0, 1))],
    loosened: ['overlap.area.mobile max 4 (default max 0)'],
    error: null,
  });
  const lines = text.split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Loosened by ui\.thresholds/);
  assert.equal(
    lines[1],
    'overlap.area > 0 (interactive controls overlap (px2); each control must be separately clickable) at /@1440x900=1142.25, /@390x900=1142.25: button#add "Add item" x button#clear "Clear order" 1142.25px2',
  );
  assert.equal(lines[2], 'consoleErrors > 0 (console error) at /@1440x900=1: seeded console error (/app.mjs)');
  assert.equal(
    lines[3],
    'CHALKO UI check FAILED: 2 problem type(s) in 2/2 views (static . via http://127.0.0.1:1; 2 view(s) = 1 route(s) x 1440x900, 390x900; initial render only, no clicks). Details and screenshots: .chalko/ui/ui-check.json',
  );
  assert.ok(lines.slice(1, 3).join(' | ').length <= 360, 'problem lines fit the gate tail');
  assert.match(
    formatReport({
      target: 'x',
      routes: ['/'],
      viewports: [[390, 900]],
      views: [view(390, [])],
      loosened: [],
      error: null,
    }),
    /^CHALKO UI check passed \(x; 1 view\(s\)/,
  );
  assert.match(
    formatReport({ target: 'none', routes: [], viewports: [], views: [], loosened: [], error: 'No UI target: x' }),
    /^ERROR No UI target: x\nCHALKO UI check FAILED: target error/,
  );
  assert.match(
    formatReport({
      target: 't',
      routes: ['/'],
      viewports: [[390, 900]],
      views: [
        {
          route: '/',
          viewport: [390, 900],
          problems: [{ key: 'load', value: null, max: 0, examples: ['net::ERR_CONNECTION_REFUSED'] }],
        },
      ],
      loosened: [],
      error: null,
    }),
    /^load failed at \/@390x900: net::ERR_CONNECTION_REFUSED/,
  );
});
test(
  'real Chrome: seeded overlap, low contrast, missing alt and console error fail; the fixed copy passes',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const bad = await dir(t),
      good = await dir(t);
    await put(bad, page());
    await put(good, page({ low: '#333', alt: ' alt="Company logo"', shift: '8px', error: false }));
    const seeded = await runUiCheck(bad);
    assert.equal(seeded.passed, false, seeded.text);
    assert.equal(seeded.views.length, 2);
    for (const v of seeded.views) {
      const keys = v.problems.map(p => p.key);
      for (const k of ['consoleErrors', 'overlap.area', 'images.missingAlt', 'contrast.belowAA'])
        assert.ok(keys.includes(k), v.viewport + ' ' + k + ': ' + seeded.text);
      assert.deepEqual(v.pageErrors, []);
      assert.deepEqual(v.failedRequests, []);
    }
    assert.match(
      seeded.text,
      /overlap\.area > 0 .* at \/@1440x1000=\d+(\.\d+)?, \/@390x900=\d+(\.\d+)?: button#save "Save order" x button#cancel "Cancel"/,
    );
    assert.match(seeded.text, /seeded console error/);
    assert.match(seeded.text, /p\.low "Helper note for the order list" \d\.\d+:1 \(needs 4\.5\)/);
    const evidence = JSON.parse(await readFile(join(bad, '.chalko/ui/ui-check.json'), 'utf8'));
    assert.equal(evidence.passed, false);
    assert.equal(evidence.views[1].screenshot, '.chalko/ui/view-root-390x900.png');
    assert.equal((await readFile(join(bad, evidence.views[1].screenshot))).subarray(1, 4).toString(), 'PNG');
    assert.equal(await readFile(join(bad, '.chalko/.gitignore'), 'utf8'), '*\n');
    const fixed = await runUiCheck(good);
    assert.equal(fixed.passed, true, fixed.text);
    assert.equal(
      fixed.views.every(v => v.metrics['controls.checked'] === 2 && v.metrics['images.checked'] === 1),
      true,
    );
  },
);
test(
  'real Chrome: a page that renders after network idle is not blank, a page that never renders is',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const late = await dir(t);
    await put(late, {
      'index.html':
        '<!doctype html><html lang="en"><title>x</title><body><div id="app"></div><script>setTimeout(()=>{document.getElementById("app").textContent="Mounted late";},1500)</script></body></html>',
    });
    const r = await runUiCheck(late, { config: parseUiConfig({ viewports: [[800, 600]] }) });
    assert.equal(r.views[0].problems.map(p => p.key).includes('blank'), false, r.text);
    const empty = await dir(t);
    await put(empty, {
      'index.html': '<!doctype html><html lang="en"><title>x</title><body><div id="app"></div></body></html>',
    });
    const e = await runUiCheck(empty, { config: parseUiConfig({ viewports: [[800, 600]] }) });
    assert.ok(e.views[0].problems.map(p => p.key).includes('blank'), e.text);
  },
);
test(
  'real Chrome: a missing module is a failed same-origin request and a page that throws is reported',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    await put(root, {
      'index.html':
        '<!doctype html><html lang="en"><title>x</title><script type="module" src="/missing.mjs"></script><script>throw new Error("boom on load")</script><p>Text</p></html>',
    });
    const r = await runUiCheck(root, { config: parseUiConfig({ viewports: [[800, 600]] }) });
    const keys = r.views[0].problems.map(p => p.key);
    assert.ok(keys.includes('failedRequests') && keys.includes('pageErrors'), r.text);
    assert.match(r.text, /404 GET \/missing\.mjs/);
    assert.match(r.text, /boom on load/);
  },
);
test(
  'real Chrome: configured ui.start server is contained, probed, measured and killed with its descendants',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t),
      port = await freePort(),
      files = page({ low: '#333', alt: ' alt="Logo"', shift: '8px', error: false });
    const bridgeToken = process.env.CHALKO_BRIDGE_TOKEN;
    process.env.CHALKO_BRIDGE_TOKEN = 'local-fixture-credential';
    t.after(() => {
      if (bridgeToken === undefined) delete process.env.CHALKO_BRIDGE_TOKEN;
      else process.env.CHALKO_BRIDGE_TOKEN = bridgeToken;
    });
    await put(root, {
      ...Object.fromEntries(Object.entries(files).map(([k, v]) => ['site/' + k, v])),
      'server.mjs': `import http from 'node:http';import {readFile,writeFile} from 'node:fs/promises';import {spawn} from 'node:child_process';import {extname,join} from 'node:path';
if(process.env.CHALKO_BRIDGE_TOKEN!==undefined||process.env.BROWSER!=='none'||process.env.CI!=='1')throw Error('unsafe or incomplete preview environment');
const kid=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await writeFile('pids.json',JSON.stringify([process.pid,kid.pid]));
const types={'.html':'text/html','.css':'text/css','.mjs':'text/javascript','.png':'image/png'};
http.createServer(async(q,s)=>{const p=q.url==='/'||q.url==='/settings'?'/index.html':q.url;try{const b=await readFile(join('site',p));s.writeHead(200,{'content-type':types[extname(p)]??'text/plain'});s.end(b);}catch{s.writeHead(404);s.end();}}).listen(+process.argv[2],'127.0.0.1',()=>console.log('ready'));`,
    });
    const config = parseUiConfig({
      url: 'http://127.0.0.1:' + port + '/',
      start: ['node', 'server.mjs', String(port)],
      routes: ['/', '/settings'],
      viewports: [[1024, 768]],
      startTimeoutMs: 20000,
    });
    const r = await runUiCheck(root, { config });
    assert.equal(r.passed, true, r.text);
    assert.equal(r.views.length, 2);
    assert.match(r.target, new RegExp('server http://127.0.0.1:' + port + ' \\(ui.start\\)'));
    const [server, grandchild] = JSON.parse(await readFile(join(root, 'pids.json'), 'utf8'));
    assert.equal(await gone(server), true, 'dev server still running');
    assert.equal(await gone(grandchild), true, 'dev server descendant still running');
    assert.equal(
      await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(2000) }).then(
        () => true,
        () => false,
      ),
      false,
      'port still answers after the check',
    );
    // Fresh ports below: Windows may keep the first port in TIME_WAIT.
    const busyPort = await freePort(),
      busy = net.createServer(c => c.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')).listen(busyPort, '127.0.0.1');
    t.after(() => busy.close());
    await new Promise(r => busy.once('listening', r));
    const refused = await runUiCheck(root, {
      config: parseUiConfig({
        url: 'http://127.0.0.1:' + busyPort + '/',
        start: ['node', 'server.mjs', String(busyPort)],
      }),
    });
    assert.equal(refused.passed, false);
    assert.match(refused.error, /already answers .* refusing to test an unknown server/);
    const crash = await runUiCheck(root, {
      config: parseUiConfig({
        url: 'http://127.0.0.1:' + (await freePort()) + '/',
        start: ['node', '-e', 'console.error("cannot bind");process.exit(3)'],
        startTimeoutMs: 5000,
      }),
    });
    assert.match(crash.error, /ui\.start exited before .* \(exit 3\): cannot bind/);
  },
);
test(
  'real Chrome via the gate: the built-in check blocks the stop with the overlap in the continuation, and passes once fixed',
  { skip: chrome ?? false, timeout: 180000 },
  async t => {
    const root = await dir(t);
    await put(root, page({ low: '#333', alt: ' alt="Logo"', error: false }));
    const options = { trustChecks: true, checksOnly: true, requireTests: false };
    const first = await runGate({
      harness: 'claude',
      input: { session_id: 's1', cwd: root, hook_event_name: 'Stop', stop_hook_active: false },
      root,
      options,
      deps: { env: {} },
    });
    assert.equal(first.output.decision, 'block', JSON.stringify(first));
    assert.match(first.reason, /chalko:ui/);
    assert.match(first.reason, /overlap\.area/);
    await writeFile(
      join(root, 'style.css'),
      (await readFile(join(root, 'style.css'), 'utf8')).replace('margin-left:-40px', 'margin-left:8px'),
    );
    const second = await runGate({
      harness: 'claude',
      input: { session_id: 's1', cwd: root, hook_event_name: 'Stop', stop_hook_active: true },
      root,
      options,
      deps: { env: {} },
    });
    assert.notEqual(second.output.decision, 'block', JSON.stringify(second));
    assert.match(second.message, /1\/1 required checks pass/);
    const untrusted = await createTask(root, 'audit', {});
    assert.ok(untrusted.manifest.checks.some(c => c.id === UI_CHECK_ID));
  },
);
test('gate pins chalko.config.json per session: an agent cannot drop the UI check with ui:false or a replacement check', async t => {
  const root = await dir(t);
  await put(root, page());
  const runs = [],
    deps = {
      env: {},
      runTask: async s => {
        runs.push(s.manifest.checks.map(c => c.id));
        s.status = 'needs_review';
        return s;
      },
    },
    stop = (session, active) =>
      runGate({
        harness: 'claude',
        input: { session_id: session, cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
        root,
        options: { checksOnly: true },
        deps,
      });
  await stop('s1', false);
  assert.deepEqual(runs.at(-1), [UI_CHECK_ID]);
  for (const config of [{ ui: false }, { checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }] }]) {
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config));
    const before = runs.length,
      r = await stop('s1', true);
    assert.equal(runs.length, before, 'no work runs with an edited policy');
    assert.equal(r.output.decision, undefined);
    assert.match(r.message, /chalko\.config\.json changed during this agent session/);
  }
  await rm(join(root, 'chalko.config.json'));
  assert.doesNotMatch((await stop('s1', true)).message ?? '', /changed during this agent session/);
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false }));
  const ran = runs.length,
    accepted = await stop('s2', false);
  assert.doesNotMatch(accepted.message ?? '', /changed during this agent session/);
  assert.equal(runs.length, ran + 1, 'a new session accepts the edited policy and runs');
});
test('a passing built-in chalko:ui check satisfies the frontend runtime-ui requirement of the verification gate', async () => {
  const { verificationGate } = await import('../../scripts/chalko/evidence.mjs');
  const state = id => ({
    revision: 'r',
    manifest: {
      files: ['index.html'],
      stack: ['Web frontend'],
      checks: [{ id, command: ['node', 'x'], required: true }],
    },
    evidence: [
      {
        checkId: id,
        status: 'passed',
        exitCode: 0,
        revision: 'r',
        endRevision: 'r',
        startedAt: 'a',
        finishedAt: 'b',
        log: 'l',
        command: ['node', 'x'],
      },
    ],
    reviewJobs: [],
    reviews: [],
    findings: [],
  });
  const reason = /need a required runtime-ui check/;
  assert.ok(!verificationGate(state(UI_CHECK_ID), 'r').reasons.some(r => reason.test(r)));
  assert.ok(verificationGate(state('tests'), 'r').reasons.some(r => reason.test(r)));
});
test(
  'real Chrome: same-origin WebSockets connect while an external origin is never contacted',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const { createServer } = await import('node:http'),
      { createHash } = await import('node:crypto');
    const a = { upgrades: 0 },
      b = { upgrades: 0, requests: 0 },
      portA = await freePort(),
      portB = await freePort();
    const html =
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>Sockets</title><main><h1 id="h">Sockets</h1><p>Two origins.</p></main><script>const s=new WebSocket("ws://127.0.0.1:' +
      portA +
      '/ws");s.onmessage=e=>{document.getElementById("h").dataset.same=e.data;};try{new WebSocket("ws://127.0.0.1:' +
      portB +
      '/ws");}catch{}</script>';
    const serverA = createServer((q, s) => {
      s.writeHead(200, { 'content-type': 'text/html' });
      s.end(html);
    });
    serverA.on('upgrade', (q, socket) => {
      a.upgrades++;
      const accept = createHash('sha1')
        .update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
      socket.write(Buffer.from([0x81, 5, ...Buffer.from('hello')]));
      socket.on('error', () => {});
    });
    const serverB = createServer((q, s) => {
      b.requests++;
      s.end();
    });
    serverB.on('upgrade', (q, socket) => {
      b.upgrades++;
      socket.destroy();
    });
    await Promise.all([
      new Promise(r => serverA.listen(portA, '127.0.0.1', r)),
      new Promise(r => serverB.listen(portB, '127.0.0.1', r)),
    ]);
    t.after(() => {
      serverA.closeAllConnections?.();
      serverA.close();
      serverB.closeAllConnections?.();
      serverB.close();
    });
    const root = await dir(t),
      r = await runUiCheck(root, {
        config: parseUiConfig({ url: 'http://127.0.0.1:' + portA + '/', viewports: [[1024, 768]] }),
      });
    assert.ok(!r.error, r.error);
    assert.ok(a.upgrades >= 1, 'same-origin socket reached its server');
    assert.equal(b.upgrades + b.requests, 0, 'external origin must never be contacted');
    assert.ok(
      r.views[0].externalBlocked.some(x => x === 'WS ws://127.0.0.1:' + portB + '/ws'),
      JSON.stringify(r.views[0].externalBlocked),
    );
  },
);

test('Chrome preflight follows Playwright install locations and reports a missing browser as blocked, not failed', async t => {
  const ok = () => {},
    win = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files', HOMEDRIVE: 'C:' };
  const seen = [],
    none = p => {
      seen.push(p);
      return false;
    };
  assert.equal(chromeExecutable({ env: win, platform: 'win32', exists: none }), null);
  assert.ok(seen.includes('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), seen.join('|'));
  assert.ok(seen.includes('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'));
  assert.equal(
    chromeExecutable({ env: {}, platform: 'linux', exists: p => p === '/opt/google/chrome/chrome' }),
    '/opt/google/chrome/chrome',
  );
  assert.match(
    browserUnavailable({ env: win, platform: 'win32', exists: () => false, load: ok }),
    /Google Chrome is not installed/,
  );
  assert.equal(
    browserUnavailable({
      env: { ...win, CHALKO_BROWSER_CHANNEL: 'msedge' },
      platform: 'win32',
      exists: () => false,
      load: ok,
    }),
    null,
    'other channels are left to Playwright',
  );
  assert.match(
    browserUnavailable({
      env: win,
      platform: 'win32',
      exists: () => true,
      load: () => {
        throw Error('x');
      },
    }),
    /Playwright is not installed/,
  );
  assert.equal(browserUnavailable({ env: win, platform: 'win32', exists: () => true, load: ok }), null);
});

test(
  'slide fit flags rendered text below 14px, including 8px that a line-height test passed and text shrunk by a transform',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    const deck = (
      size,
      scale = 1,
      { deckCss = '', sourceCss = '' } = {},
    ) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{margin:0;font:20px Arial}#deck{transform:scale(${scale});transform-origin:0 0;${deckCss}}
      #s1{width:600px;height:300px;position:relative;overflow:hidden;padding:20px}#source{font-size:${size}px;margin:0;${sourceCss}}</style>
      <div id="deck"><section id="s1"><h1>Kasım özeti</h1><p id="source">Kaynak: satış raporu</p></section></div>`;
    const cfg = parseUiConfig({ viewports: [[1000, 700]], sections: [{ id: 's1', selector: '#s1', fit: true }] });
    const small = async (size, scale, css) => {
      await writeFile(join(root, 'index.html'), deck(size, scale, css));
      const result = await runUiCheck(root, { config: cfg });
      return result.sectionViews[0].renderedFindings.filter(f => f.key === 'slides.smallText').map(f => f.detail);
    };
    await mkdir(root, { recursive: true });
    const eight = await small(8);
    assert.equal(eight.length, 1, 'an 8px line was missed by the old line-height test');
    assert.match(eight[0], /rendered slide font size is 8px; minimum 14px/);
    assert.equal((await small(13)).length, 1);
    assert.deepEqual(await small(14), []);
    // 20px text in a frame scaled to half renders at 10px.
    assert.equal((await small(20, 0.5)).length > 0, true);
    // An unscaled 14px line whose line box is fractional (Georgia, line-height 1.13: 15.81px over a rounded offsetHeight of 16) is
    // 14px; the old box ratio measured 13.7px.
    assert.deepEqual(await small(14, 1, { sourceCss: 'font-family:Georgia,serif;line-height:1.13' }), []);
    // The individual scale property and zoom shrink rendered text too; computed font-size does not show either.
    assert.match((await small(20, 1, { deckCss: 'scale:0.5' }))[0] ?? '', /rendered slide font size is 10px/);
    assert.match((await small(20, 1, { deckCss: 'zoom:0.5' }))[0] ?? '', /rendered slide font size is 10px/);
  },
);

test(
  'a page taller than the visual review image limit is captured down to it and the clip is named',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    // Native A/B 2026-12-05: a 14-slide deck stacked at 390 px was 13,475 px tall and every visual review of it was refused.
    const root = await dir(t);
    await put(root, {
      'index.html':
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tall</title>' +
        '<style>body{margin:0;font:16px system-ui}section{height:1000px}</style>' +
        Array.from({ length: 12 }, (_, i) => '<section><h2>Slide ' + (i + 1) + '</h2></section>').join(''),
    });
    const run = await runUiCheck(root, { config: parseUiConfig({ viewports: [[390, 900]] }) });
    const view = run.views[0],
      png = await readFile(join(root, view.screenshot));
    assert.equal(png.readUInt32BE(16), 390);
    assert.equal(png.readUInt32BE(20), 8192);
    assert.ok(view.coverageLimits.some(l => /first 8192 px of a 1[0-9]{4} px page/.test(l)));
  },
);
