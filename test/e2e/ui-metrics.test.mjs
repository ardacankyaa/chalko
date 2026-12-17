import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  CAPTURE_METRICS,
  parseCssColor,
  contrastRatio,
  blendOver,
  overlapArea,
  buildMetricRecord,
  measureCaptureMetricsWithExamples,
} from '../../src/checks/ui/metrics.mjs';

const CAPTURE_METRIC_NAMES = CAPTURE_METRICS.map(metric => metric.name);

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

const metrics = { 'contrast.min': 2.32, 'overlap.area': 880 },
  metricInfo = {
    'contrast.min': { unit: 'ratio', method: 'Lowest ratio', coverage: '11 sampled' },
    'overlap.area': { unit: 'px2', method: 'Summed boxes', coverage: '8 controls' },
  };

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
