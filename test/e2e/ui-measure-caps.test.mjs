import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../src/checks/ui/browser.mjs';
import { parseUiConfig } from '../../src/checks/ui/config.mjs';
import { CAPTURE_METRICS, MEASURE_CAPS, measureCaptureMetricsWithExamples } from '../../src/checks/ui/metrics.mjs';
import { runUiCheck } from '../../src/checks/ui/run.mjs';
import { startStaticServer } from '../../src/checks/ui/target.mjs';
import { inspectView } from '../../src/checks/ui/view.mjs';
import { runCheck } from '../../src/cli/check.mjs';

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ui-caps-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  return root;
}
const html = body =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title><style>body{font:16px sans-serif;margin:24px;color:#111;background:#fff}button{min-height:48px;min-width:48px;font:inherit}</style></head><body><h1>Orders</h1>' +
  body +
  '</body></html>';
const many = (count, one) => Array.from({ length: count }, (_, i) => one(i)).join('\n');
const button = i => '<button>Order ' + i + '</button>';

test('a defect after hundreds of good controls or thousands of good texts is found', async t => {
  const root = await project(t, {
    'controls.html': html(
      many(450, button) +
        '<p><button></button></p><p><button>Pay</button><button style="margin-left:-20px">Ship</button></p>' +
        '<p><button aria-label="Close" style="min-width:0;min-height:0;width:16px;height:16px;padding:0"></button></p>',
    ),
    'focus.html': html(many(150, button) + '<button style="outline:none">Last</button>'),
    'text.html': html(many(3100, i => '<span>Order ' + i + '</span>') + '<p style="color:#bbb">faint</p>'),
  });
  const result = await runUiCheck(root, {
    config: parseUiConfig({
      static: '.',
      routes: ['/controls.html', '/focus.html', '/text.html'],
      viewports: [[390, 800]],
    }),
  });
  assert.deepEqual(
    result.views.map(view => [view.route, view.problems.map(problem => [problem.key, problem.value]).slice(0, 4)]),
    [
      [
        '/controls.html',
        [
          ['overlap.area', 960],
          ['controls.unnamed', 1],
          ['targets.below24', 1],
        ],
      ],
      ['/focus.html', [['focus.noIndicator', 1]]],
      ['/text.html', [['contrast.belowAA', 1]]],
    ],
    result.text,
  );
  assert.deepEqual(
    result.views.map(view => view.unmeasured),
    [[], [], []],
  );
});

test('a page with more text than is measured is Needs review and says so, unless nothing enforces contrast', async t => {
  const check = async ui => {
    const root = await project(t, {
      'chalko.config.json': JSON.stringify({ ui: { viewports: [[1280, 800]], ...ui } }),
      'index.html': html(
        '<div id="log"></div><script>for (let i = 0; i <= ' +
          MEASURE_CAPS.texts +
          '; i++) log.append(Object.assign(document.createElement("span"), { textContent: "w" + i + " " }));</script>',
      ),
    });
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['commit', '-qm', 'page'],
    ])
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: root,
        stdio: 'pipe',
      });
    return runCheck(root, { options: { maxMinutes: 2, requireTests: false } });
  };
  const [enforced, reported] = await Promise.all([check({}), check({ thresholds: { 'contrast.belowAA': null } })]);
  assert.equal(enforced.status, 'Needs review');
  assert.deepEqual(enforced.result.findings, []);
  assert.deepEqual(enforced.result.coverage, [
    'The rendered UI check measured only part of a page: text contrast at /@1280x800 (only the first ' +
      MEASURE_CAPS.texts +
      ' pieces of text).',
  ]);
  assert.deepEqual([reported.status, reported.result.coverage], ['Verified', []]);
  for (const { result } of [enforced, reported])
    assert.match(result.checks[0].notes.at(-1), /the first 8000 px of a \d+ px page; the rest is not pictured\.$/);
});

// Each control's own handler takes 20 ms, as a page whose focus rules restyle the whole app does.
const SLOW = html(
  many(
    30,
    i => '<button onfocus="for (const end = performance.now() + 20; performance.now() < end; );">' + i + '</button>',
  ),
);

test('the views of a check share the time for focus, and one with none left says so', async t => {
  const root = await project(t, { 'index.html': SLOW });
  const [server, browser] = await Promise.all([startStaticServer(root), launchBrowser()]);
  t.after(() => Promise.all([server.close(), browser.close()]));
  const focusBudget = { remainingMs: 200 };
  const views = [];
  for (const width of [1280, 1000])
    views.push(
      await inspectView(browser, {
        origin: server.origin,
        allowedOrigins: new Set([server.origin]),
        route: '/',
        viewport: [width, 800],
        shot: join(root, width + '.png'),
        focusBudget,
      }),
    );
  assert.deepEqual(
    views.map(view => view.error),
    [undefined, undefined],
  );
  assert.ok(views[0].cut.focus.measured > 0 && views[0].cut.focus.measured < 30, JSON.stringify(views[0].cut));
  assert.deepEqual([views[1].cut, focusBudget.remainingMs], [{ focus: { measured: 0, of: 30 } }, 0]);
});

test('each part of a view says how far it was measured, and the focus pass ends in its time', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.setContent(SLOW);
  const measure = caps => measureCaptureMetricsWithExamples(page, { ...MEASURE_CAPS, ...caps });
  const whole = await measure({});
  assert.deepEqual([whole.cut, whole.metrics['focus.checked']], [{}, 30]);
  const { cut, metrics } = await measure({ focusMs: 100 });
  assert.deepEqual(Object.keys(cut), ['focus']);
  assert.ok(cut.focus.measured > 0 && cut.focus.measured < 30, JSON.stringify(cut));
  assert.deepEqual([cut.focus.of, metrics['focus.checked']], [30, cut.focus.measured]);
  assert.deepEqual((await measure({ controls: 10, texts: 5 })).cut, {
    texts: { measured: 5, of: null },
    controls: { measured: 10, of: 30 },
    focus: { measured: 10, of: 30 },
  });
});

test('the report says that time, and no number of controls, limits the focus measurement', () => {
  const { method } = CAPTURE_METRICS.find(metric => metric.name === 'focus.checked');
  assert.match(method, /time/);
  assert.doesNotMatch(method, /\d/);
});
