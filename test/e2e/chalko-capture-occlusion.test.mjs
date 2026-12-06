import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { measureCaptureMetrics } from '../../scripts/chalko/capture-metrics.mjs';
import { browserUnavailable } from '../../scripts/chalko/ui-check.mjs';
// Synthetic pages only. Cards scrolled under a bottom tab bar must not be counted as overlapping controls.
const skip = browserUnavailable() ?? false;
const shell = body =>
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>t</title><style>*{box-sizing:border-box}body{margin:0;font:16px system-ui}button,a{display:block;padding:12px;border:1px solid #111;background:#eee;color:#111;font:inherit;text-decoration:none}</style><body>' +
  body +
  '</body></html>';
const metrics = async (page, html) => {
  await page.setContent(html);
  return (await measureCaptureMetrics(page)).metrics;
};

test(
  'real Chrome: content clipped by a scroll container under a tab bar is not overlap; pinned occlusion is separate; real overlap still counts',
  { skip, timeout: 60000 },
  async t => {
    const { chromium } = createRequire(import.meta.url)('playwright'),
      browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
    // React Native Web shape: a scroll view above an absolutely positioned tab bar.
    const rnw = await metrics(
      page,
      shell(
        '<div style="position:relative;height:600px"><div style="position:absolute;top:0;left:0;right:0;bottom:64px;overflow-y:auto">' +
          Array.from({ length: 8 }, (_, i) => '<button style="height:120px;width:100%">Card ' + i + '</button>').join(
            '',
          ) +
          '</div><nav style="position:absolute;left:0;right:0;bottom:0;height:64px;display:flex"><a href="#a" style="flex:1">Lists</a><a href="#b" style="flex:1">Explore</a></nav></div>',
      ),
    );
    assert.equal(rnw['overlap.area'], 0);
    assert.equal(rnw['overlap.pinned'], 0);
    // Document scroll under a fixed bar: reachable by scrolling, so occlusion rather than overlap.
    const fixed = await metrics(
      page,
      shell(
        '<main>' +
          Array.from({ length: 8 }, (_, i) => '<button style="height:120px;width:100%">Card ' + i + '</button>').join(
            '',
          ) +
          '</main><nav style="position:fixed;left:0;right:0;bottom:0;height:64px;display:flex"><a href="#a" style="flex:1">Lists</a><a href="#b" style="flex:1">Explore</a></nav>',
      ),
    );
    assert.equal(fixed['overlap.area'], 0);
    assert.ok(fixed['overlap.pinned'] > 0, JSON.stringify(fixed));
    // Two flow controls stacked by a negative margin: a defect.
    const bad = await metrics(
      page,
      shell(
        '<div style="display:flex;padding:16px"><button>Add item</button><button style="margin-left:-34px">Clear order</button></div>',
      ),
    );
    assert.ok(bad['overlap.area'] > 0, JSON.stringify(bad));
    assert.equal(bad['overlap.pinned'], 0);
  },
);
