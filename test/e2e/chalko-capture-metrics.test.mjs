import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createTask, runTask } from '../../scripts/chalko/harness.mjs';
import {
  CAPTURE_METRICS,
  CAPTURE_METRIC_NAMES,
  COUNT_METRICS,
  parseCssColor,
  contrastRatio,
  relativeLuminance,
  blendOver,
  overlapArea,
  buildMetricRecord,
  metricsPrompt,
  measureCaptureMetricsWithExamples,
} from '../../scripts/chalko/capture-metrics.mjs';
import { parseCaptureMetrics, parseCaptureMetricInfo } from '../../scripts/chalko/visual-apply.mjs';
// Pure helpers and packet validation only; browser measurement is covered by qa/capture-metrics.mjs with synthetic opportunities.
test('metric names are stable, unique, bounded and valid criterion names', () => {
  assert.equal(Object.isFrozen(CAPTURE_METRICS), true);
  assert.equal(new Set(CAPTURE_METRIC_NAMES).size, CAPTURE_METRICS.length);
  assert.ok(CAPTURE_METRICS.length <= 40);
  assert.ok(
    CAPTURE_METRICS.every(
      m => /^[a-zA-Z0-9_.:-]{1,80}$/.test(m.name) && m.unit && m.method && ['count', 'value'].includes(m.kind),
    ),
  );
  assert.deepEqual(
    CAPTURE_METRIC_NAMES,
    [
      'contrast.min',
      'contrast.belowAA',
      'contrast.sampled',
      'contrast.skipped',
      'overlap.area',
      'overlap.pinned',
      'overlap.controls',
      'targets.checked',
      'targets.below24',
      'targets.below44',
      'targets.minSize',
      'overflow.horizontal',
      'images.checked',
      'images.missingAlt',
      'controls.checked',
      'controls.unnamed',
      'focus.checked',
      'focus.noIndicator',
      'layout.emptyBlocks',
      'layout.rowMisaligned',
      'layout.columnMisaligned',
      'text.clipped',
      'a11y.duplicateIds',
      'a11y.brokenAriaRefs',
    ],
    'new signals are appended; existing names keep their order',
  );
});
test('WCAG contrast formula matches published values and alpha compositing', () => {
  assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
  assert.equal(contrastRatio([255, 255, 255], [255, 255, 255]), 1);
  assert.equal(Math.round(contrastRatio([118, 118, 118], [255, 255, 255]) * 100) / 100, 4.54);
  assert.equal(contrastRatio([10, 20, 30], [200, 210, 220]), contrastRatio([200, 210, 220], [10, 20, 30]));
  assert.equal(relativeLuminance([255, 255, 255]), 1);
  assert.equal(relativeLuminance([0, 0, 0]), 0);
  assert.deepEqual(blendOver([0, 0, 0, 0.5], [255, 255, 255]), [127.5, 127.5, 127.5]);
  assert.deepEqual(blendOver([10, 20, 30, 1], [255, 255, 255]), [10, 20, 30]);
  assert.deepEqual(parseCssColor('rgb(1, 2, 3)'), [1, 2, 3, 1]);
  assert.deepEqual(parseCssColor('rgba(1, 2, 3, 0.5)'), [1, 2, 3, 0.5]);
  assert.deepEqual(parseCssColor('rgb(1 2 3 / 50%)'), [1, 2, 3, 0.5]);
  assert.deepEqual(parseCssColor('color(srgb 1 0 0.5)'), [255, 0, 127.5, 1]);
  assert.equal(parseCssColor('oklch(0.5 0.1 20)'), null);
  assert.equal(parseCssColor('transparent'), null);
});
test('overlap area is intersection only and ignores touching edges', () => {
  const box = (left, top, right, bottom) => ({ left, top, right, bottom });
  assert.equal(overlapArea(box(0, 0, 120, 44), box(100, 0, 220, 44)), 880);
  assert.equal(overlapArea(box(0, 0, 10, 10), box(10, 0, 20, 10)), 0);
  assert.equal(overlapArea(box(0, 0, 10, 10), box(20, 20, 30, 30)), 0);
  assert.equal(overlapArea(box(0, 0, 100, 100), box(10, 10, 20, 20)), 100);
  assert.equal(overlapArea(box(0, 0, 10, 10), box(5, 5, 15, 15)), overlapArea(box(5, 5, 15, 15), box(0, 0, 10, 10)));
});
test('measured records reject invalid values and omit metrics that were not measurable', () => {
  const record = buildMetricRecord({
    metrics: { 'overlap.area': 0, 'contrast.sampled': 0, 'contrast.skipped': 3 },
    coverage: { 'overlap.area': '0 controls' },
  });
  assert.deepEqual(
    Object.keys(record.metrics),
    ['contrast.skipped', 'contrast.sampled', 'overlap.area'].sort(
      (a, b) => CAPTURE_METRIC_NAMES.indexOf(a) - CAPTURE_METRIC_NAMES.indexOf(b),
    ),
  );
  assert.equal('contrast.min' in record.metrics, false);
  assert.equal(record.metricInfo['contrast.skipped'].coverage, 'not reported');
  assert.equal(record.metricInfo['overlap.area'].unit, 'px2');
  for (const bad of [-1, 1.5, Infinity, '2'])
    assert.throws(() => buildMetricRecord({ metrics: { 'targets.below24': bad } }), /Invalid measured value/);
});
test('packet metrics keep documented meaning and info stays descriptive and bounded', () => {
  assert.deepEqual(parseCaptureMetrics({ 'contrast.min': 4.5, 'custom-metric': -3, flag: true }), {
    'contrast.min': 4.5,
    'custom-metric': -3,
    flag: true,
  });
  assert.deepEqual(parseCaptureMetrics(undefined), {});
  for (const bad of [
    { 'targets.below24': -1 },
    { 'targets.below44': 1.5 },
    { 'overlap.area': true },
    { 'contrast.min': '4.5' },
    { 'bad name': 1 },
  ])
    assert.throws(() => parseCaptureMetrics(bad), /Invalid visual capture metrics/);
  assert.ok(COUNT_METRICS.includes('focus.noIndicator') && !COUNT_METRICS.includes('overlap.area'));
  const metrics = { 'overlap.area': 880 },
    ok = { 'overlap.area': { unit: 'px2', method: 'Sum of boxes', coverage: '8 controls' } };
  assert.deepEqual(parseCaptureMetricInfo(ok, metrics), ok);
  assert.deepEqual(parseCaptureMetricInfo(undefined, metrics), {});
  for (const bad of [
    { other: ok['overlap.area'] },
    { 'overlap.area': { unit: 'px2', method: 'm' } },
    { 'overlap.area': { ...ok['overlap.area'], extra: 'x' } },
    { 'overlap.area': { ...ok['overlap.area'], coverage: 'x'.repeat(401) } },
    { 'overlap.area': { ...ok['overlap.area'], unit: ' ' } },
    [],
    null,
  ])
    assert.throws(() => parseCaptureMetricInfo(bad, metrics), /Invalid visual capture metric info/);
});
test('prompt block is unchanged without metrics and lists values, methods and the already-satisfied rule with them', () => {
  const old = capture =>
    '\nOpt-in UI/UX application is enabled. Add verification.check {"metric":"name","op":">=|<=|>|<|==","value":number or boolean} to an opportunity only when one of these host-measured capture metrics decides its criterion: ' +
    JSON.stringify(capture) +
    '; otherwise omit it. Do not propose changes whose criterion these metrics already satisfy. Mark optional taste-only opportunities with "taste":true.';
  assert.equal(metricsPrompt({ desktop: {} }), old({ desktop: {} }));
  assert.equal(metricsPrompt({}), old({}));
  assert.equal(metricsPrompt(undefined), old(undefined));
  const text = metricsPrompt(
    { desktop: { 'contrast.min': 2.32, 'overlap.area': 0, 'x-custom': 3 }, mobile: {} },
    { desktop: { 'contrast.min': { unit: 'ratio', method: 'Lowest ratio', coverage: '11 sampled, 1 skipped' } } },
  );
  assert.match(
    text,
    /desktop:\n - contrast\.min = 2\.32 ratio \[11 sampled, 1 skipped\]\n - overlap\.area = 0 px2\n - x-custom = 3$/m,
  );
  assert.ok(!text.includes('mobile:'));
  assert.match(text, / - contrast\.min: Lowest ratio/);
  assert.match(text, / - overlap\.area: Summed intersection area/);
  assert.match(text, /If the current value already satisfies the intended criterion, do not propose that opportunity/);
  assert.match(text, /own view/);
});
// Pipeline coverage with synthetic captures and agent responses; no browser, model or account call.
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = b => createHash('sha256').update(b).digest('hex');
async function packetFixture(t, { view, apply }) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-capture-metrics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'ui-check.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['desktop'],
        criteria: 'Distinct readable controls.',
        ...(apply ? { applyOpportunities: 'auto' } : {}),
      },
    }),
  );
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 8 }),
    prompts = [];
  const deps = {
    executeCheck: async ({ command }) => {
      const startedAt = new Date().toISOString();
      await mkdir(join(root, '.chalko/captures'), { recursive: true });
      await writeFile(join(root, '.chalko/captures/desktop.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(png), ...view }],
      });
      await writeFile(join(root, '.chalko/captures/review.json'), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'Synthetic capture' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        prompts.push(o.prompt);
        return {
          status: 'completed',
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desktop', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
          text: JSON.stringify({
            reviewedImages: ['desktop'],
            improvementReviews: [{ imageId: 'desktop', status: 'reviewed', observation: 'Synthetic.' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desktop', dimension, status: 'pass', observation: 'Synthetic.' }),
            ),
            findings: [],
            summary: 'Synthetic',
            limits: ['Synthetic'],
          }),
        };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Synthetic' }),
      };
    },
  };
  return { s, deps, prompts };
}
const metrics = { 'contrast.min': 2.32, 'overlap.area': 880 },
  metricInfo = {
    'contrast.min': { unit: 'ratio', method: 'Lowest ratio', coverage: '11 sampled' },
    'overlap.area': { unit: 'px2', method: 'Summed boxes', coverage: '8 controls' },
  };
test('a packet with metrics and info reaches the visual review prompt only when application is enabled', async t => {
  const on = await packetFixture(t, { view: { metrics, metricInfo }, apply: true });
  await runTask(on.s, on.deps);
  assert.equal(on.s.status, 'verified');
  assert.equal(on.prompts.length, 1);
  assert.match(on.prompts[0], / - contrast\.min = 2\.32 ratio \[11 sampled\]/);
  assert.match(on.prompts[0], / - overlap\.area = 880 px2/);
  assert.match(on.prompts[0], /already satisfies the intended criterion/);
  const off = await packetFixture(t, { view: { metrics, metricInfo }, apply: false });
  await runTask(off.s, off.deps);
  assert.equal(off.s.status, 'verified');
  assert.ok(!off.prompts[0].includes('Opt-in') && !off.prompts[0].includes('contrast.min'));
  const plain = await packetFixture(t, { view: {}, apply: true });
  await runTask(plain.s, plain.deps);
  assert.match(plain.prompts[0], /decides its criterion: \{"desktop":\{\}\}; otherwise omit it\./);
});
test('invalid metric values or info make the capture unavailable instead of being reviewed', async t => {
  for (const view of [
    { metrics: { 'targets.below24': -1 } },
    { metrics: { 'overlap.area': true } },
    { metrics, metricInfo: { 'contrast.min': { unit: 'ratio' } } },
    { metrics: {}, metricInfo: { 'contrast.min': metricInfo['contrast.min'] } },
  ]) {
    const f = await packetFixture(t, { view, apply: true });
    await runTask(f.s, f.deps);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.s.status, 'needs_review');
    assert.match(f.s.stopReason, /Visual capture unavailable: Invalid visual capture/);
  }
});
test('structural a11y hygiene metrics detect duplicate IDs and broken ARIA references accurately', async t => {
  let chromium;
  try {
    ({ chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'));
  } catch (e) {
    t.skip('Playwright unavailable: ' + e.code);
    return;
  }
  const browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 420 } });
  await page.setContent(
    '<!doctype html><html lang="en"><title>Clean</title><label id="lbl">Email</label><input aria-labelledby="lbl"><p id="note">Hint</p></html>',
  );
  const clean = await measureCaptureMetricsWithExamples(page);
  assert.equal(clean.metrics['a11y.duplicateIds'], 0);
  assert.equal(clean.metrics['a11y.brokenAriaRefs'], 0);

  await page.setContent(
    '<!doctype html><html lang="en"><title>Flawed</title><div id="dup">One</div><div id="dup">Two</div><button aria-labelledby="missing-label" aria-describedby="also-missing">Save</button></html>',
  );
  const bad = await measureCaptureMetricsWithExamples(page);
  assert.equal(bad.metrics['a11y.duplicateIds'], 1);
  assert.equal(bad.metrics['a11y.brokenAriaRefs'], 1);
  assert.match(bad.examples['a11y.duplicateIds'][0], /#dup \(2x\)/);
  assert.match(bad.examples['a11y.brokenAriaRefs'][0], /#missing-label/);
});
