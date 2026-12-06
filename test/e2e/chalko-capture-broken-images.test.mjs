import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { measureCaptureMetricsWithExamples, CAPTURE_METRICS } from '../../scripts/chalko/capture-metrics.mjs';
import { parseCaptureMetricInfo } from '../../scripts/chalko/visual-apply.mjs';
// An <img> that failed to load leaves a blank box, and layout.emptyBlocks must not stay 0 just because any <img> counts as visible
// content. Pages are served from a routed fake origin (missing files answer 404); real Chrome, no model call.
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const style =
  '<style>*{box-sizing:border-box}body{margin:0;padding:16px;font:16px/1.4 system-ui}.card,.frame{border:1px solid #111;width:140px;min-height:90px;margin:8px 0}</style>';
const loaded =
  style +
  `<section><h1>Welcome</h1><img src="${png}" width="82" height="82" alt=""></section><div class="card"><img src="${png}" width="40" height="40" alt="Logo"></div>` +
  // A lazy image far below the fold is never requested (complete=false): not judged, even though its file is missing.
  '<div style="height:6000px"></div><img loading="lazy" src="lazy-missing.png" width="40" height="40" alt="">';
const broken =
  style +
  '<section><h1>Welcome</h1><img id="hero" src="data:image/png;base64,AAAA" width="82" height="82" alt=""></section>' +
  // An unsized broken image with alt="" collapses to 0x0 inside a bordered card: the card is the visible empty block.
  '<div class="card" id="logo-card"><img src="missing-logo.png" alt=""></div>' +
  // A sized broken image inside a bordered frame is counted once, as the image, not again as its frame.
  '<div class="frame"><img src="missing-photo.png" width="60" height="60" alt=""></div>' +
  '<div style="height:6000px"></div><img loading="lazy" src="lazy-missing.png" width="40" height="40" alt="">';
test('broken or source-less images count as empty blocks; loaded and lazy unrequested images do not', async t => {
  assert.match(CAPTURE_METRICS.find(m => m.name === 'layout.emptyBlocks').method, /naturalWidth 0/);
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 600 } }),
    requested = [];
  let body = '';
  await page.route('http://fixture.test/**', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/')
      return r.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="en"><title>Hero</title><body>' + body + '</body></html>',
      });
    requested.push(u.pathname);
    return r.fulfill({ status: 404, body: '' });
  });
  const open = async html => {
    body = html;
    await page.goto('http://fixture.test/', { waitUntil: 'load' });
    return measureCaptureMetricsWithExamples(page);
  };
  const ok = await open(loaded);
  assert.equal(
    ok.metrics['layout.emptyBlocks'],
    0,
    'loaded images are content: ' + JSON.stringify(ok.examples['layout.emptyBlocks'] ?? []),
  );
  assert.match(ok.metricInfo['layout.emptyBlocks'].coverage, /1 incomplete <img> \(lazy or still loading\) not judged/);
  assert.ok(!requested.includes('/lazy-missing.png'), 'the lazy image below the fold was never requested');
  const bad = await open(broken),
    ex = bad.examples['layout.emptyBlocks'] ?? [];
  assert.equal(
    bad.metrics['layout.emptyBlocks'],
    3,
    'hero image, emptied logo card and framed photo: ' + JSON.stringify(ex),
  );
  assert.ok(
    ex.some(x => /^img#hero\[src="data:image\/png;base64,AAAA"\] broken image 82x82px$/.test(x)),
    JSON.stringify(ex),
  );
  assert.ok(
    ex.some(x => /^div#logo-card 140x90px$/.test(x)),
    JSON.stringify(ex),
  );
  assert.ok(
    ex.some(x => /^img\[src="http:\/\/fixture\.test\/missing-photo\.png"\] broken image 60x60px$/.test(x)),
    JSON.stringify(ex),
  );
  assert.match(bad.metricInfo['layout.emptyBlocks'].coverage, /3 broken <img> found, 2 counted/);
  assert.ok(!requested.includes('/lazy-missing.png'), 'still not requested on the broken page');
  // The packet reader bounds method/coverage text; the measured record must still pass it.
  for (const r of [ok, bad])
    assert.deepEqual(
      Object.keys(parseCaptureMetricInfo(r.metricInfo, r.metrics)).sort(),
      Object.keys(r.metrics).sort(),
    );
  // An <img> rendered with no source at all draws the same blank box.
  const empty = await open(style + '<p>Profile</p><img width="50" height="50" alt="">');
  assert.equal(empty.metrics['layout.emptyBlocks'], 1);
  assert.match(empty.examples['layout.emptyBlocks'][0], /^img\[src=""\] image without a source 50x50px$/);
  // aria-hidden and inert hide nothing visually: a decorative broken image still draws a blank box.
  const hidden = await open(
      style +
        '<p>Gallery</p><img id="deco" aria-hidden="true" src="missing-deco.png" width="50" height="50" alt=""><div inert><img id="inert-photo" src="missing-inert.png" width="40" height="40" alt=""></div>',
    ),
    hx = hidden.examples['layout.emptyBlocks'] ?? [];
  assert.equal(hidden.metrics['layout.emptyBlocks'], 2, 'aria-hidden and inert broken images: ' + JSON.stringify(hx));
  // Notes name an element by its first two class names, split on whitespace (not on the letter "s").
  const classed = await open(
    style + '<p>Stats</p><div class="stats sidebar panel" style="border:1px solid #111;width:120px;height:40px"></div>',
  );
  assert.deepEqual(classed.examples['layout.emptyBlocks'], ['div.stats.sidebar 120x40px']);
  assert.ok(
    hx.some(x => /^img#deco\[src=".*missing-deco\.png"\] broken image 50x50px$/.test(x)) &&
      hx.some(x => /^img#inert-photo\[src=".*missing-inert\.png"\] broken image 40x40px$/.test(x)),
    JSON.stringify(hx),
  );
});
