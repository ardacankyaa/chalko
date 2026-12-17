import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { measureCaptureMetricsWithExamples, CAPTURE_METRICS } from '../../src/checks/ui/metrics.mjs';

const CAPTURE_METRIC_NAMES = CAPTURE_METRICS.map(metric => metric.name);

const style =
  '<style>*{box-sizing:border-box}body{margin:0;padding:16px;font:16px/1.4 system-ui}button{font:16px system-ui;padding:6px 12px;border:1px solid #111;background:#fff}' +
  'ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid #ccc}' +
  'output{display:block;margin-top:16px;padding-top:16px;border-top:1px solid #ccc}.row{display:flex;gap:8px;align-items:flex-start}.box{width:120px;overflow:hidden;white-space:nowrap}.dots{text-overflow:ellipsis}</style>';

const clean =
  style +
  '<ul id="cart"><li><span>2 × Notebook</span><span><button>Reduce</button> <button>Remove</button></span></li><li><span>1 × Notebook</span><span><button>Reduce</button> <button>Remove</button></span></li></ul>' +
  '<output>Total: $30.00</output><hr><div class="row"><button>Add item</button><button>Clear order</button></div><div class="box dots">A long label that is clipped with an ellipsis</div>';

const flawed =
  style +
  '<ul id="cart"><li><span>2 × Notebook</span><span><button>Reduce</button> <button>Remove</button></span></li><li><span>1 × Notebook</span><span><button>Remove</button></span><span style="width:90px"></span></li></ul>' +
  '<output id="quote"></output><output id="status"></output><div class="row"><button>Add item</button><button style="margin-top:20px">Clear order</button></div><div class="box">A long label that is cut off without an ellipsis</div>';

const names = ['layout.emptyBlocks', 'layout.rowMisaligned', 'layout.columnMisaligned', 'text.clipped'];

test('layout signals count stray empty blocks, misaligned controls and clipped text, and stay at zero on a clean page', async t => {
  for (const n of names) assert.ok(CAPTURE_METRIC_NAMES.includes(n), n + ' is a declared metric');
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 600 } });
  await page.setContent(clean);
  const ok = await measureCaptureMetricsWithExamples(page);
  for (const n of names)
    assert.equal(ok.metrics[n], 0, n + ' on the clean page: ' + JSON.stringify(ok.examples[n] ?? []));
  await page.setContent(flawed);
  const bad = await measureCaptureMetricsWithExamples(page);
  assert.equal(
    bad.metrics['layout.emptyBlocks'],
    2,
    'two empty bordered output blocks: ' + JSON.stringify(bad.examples['layout.emptyBlocks'] ?? []),
  );
  assert.equal(
    bad.metrics['layout.rowMisaligned'],
    1,
    'Clear order sits 20px lower than Add item: ' + JSON.stringify(bad.examples['layout.rowMisaligned'] ?? []),
  );
  assert.equal(
    bad.metrics['layout.columnMisaligned'],
    1,
    "the second row's Remove ends at a different x: " + JSON.stringify(bad.examples['layout.columnMisaligned'] ?? []),
  );
  assert.equal(
    bad.metrics['text.clipped'],
    1,
    'one label cut off without an ellipsis: ' + JSON.stringify(bad.examples['text.clipped'] ?? []),
  );
  assert.match(bad.examples['layout.emptyBlocks'][0], /output#quote/);
  assert.match(bad.examples['text.clipped'][0], /A long label/);
  for (const n of names) assert.match(bad.metricInfo[n].coverage, /\d/, n + ' reports what it covered');
});
