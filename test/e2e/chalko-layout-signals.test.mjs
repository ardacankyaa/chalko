import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { measureCaptureMetricsWithExamples, CAPTURE_METRIC_NAMES } from '../../scripts/chalko/capture-metrics.mjs';
// Deterministic layout signals for flaws a reviewer otherwise has to guess from pixels: empty bordered output blocks under an
// empty order, Remove buttons at different x positions in repeated rows, and generic same-row misalignment and clipped text.
// Real Chrome; no model call.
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
test('the measured layout signals and their elements reach the visual reviewer; packets without them keep the prompt unchanged', async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path'),
    { createHash } = await import('node:crypto');
  const { createTask, runTask } = await import('../../scripts/chalko/harness.mjs'),
    { UI_CAPTURE_PACKET } = await import('../../scripts/chalko/ui-check.mjs'),
    { layoutEvidencePrompt } = await import('../../scripts/chalko/capture-metrics.mjs');
  assert.equal(layoutEvidencePrompt({ desktop: { 'overlap.area': 0 } }), '', 'no layout signal measured: no block');
  const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
    sha = b => createHash('sha256').update(b).digest('hex');
  const run = async withSignals => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-layout-prompt-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1></main></html>',
    );
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({ visualReview: true, ui: { static: '.', routes: ['/'] } }),
    );
    const s = await createTask(root, 'audit', {
        adapter: 'codex',
        trustChecks: true,
        concurrency: 1,
        maxAgentCalls: 8,
      }),
      prompts = [];
    await runTask(s, {
      executeCheck: async ({ command }) => {
        const startedAt = new Date().toISOString();
        await mkdir(join(root, '.chalko/captures'), { recursive: true });
        const views = s.manifest.visualReview.views.map(id => ({
          id,
          path: '.chalko/captures/chalko-ui-' + id + '.png',
          sha256: sha(png),
          ...(withSignals
            ? {
                metrics: {
                  'layout.emptyBlocks': id === s.manifest.visualReview.views[0] ? 2 : 0,
                  'layout.rowMisaligned': 0,
                  'layout.columnMisaligned': 0,
                  'text.clipped': 0,
                },
                examples:
                  id === s.manifest.visualReview.views[0]
                    ? { 'layout.emptyBlocks': ['output#quote 476x17px', 'output#status 476x17px'] }
                    : {},
              }
            : {}),
        }));
        for (const v of views) await writeFile(join(root, v.path), png);
        const captureText = JSON.stringify({
          schema: 1,
          producer: 'chalko:ui',
          revision: s.revision,
          capturedAt: new Date().toISOString(),
          checkPassed: true,
          views,
        });
        await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
        return {
          command,
          status: 'passed',
          exitCode: 0,
          startedAt,
          finishedAt: new Date().toISOString(),
          output: 'fixture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
        };
      },
      invokeAgent: async o => {
        if (o.purpose === 'visual-review') {
          prompts.push(o.prompt);
          const r = o.imageInputs.map(i => ({
            id: i.id,
            sha256: sha(i.data),
            width: 1,
            height: 1,
            bytes: i.data.length,
            mediaType: 'image/png',
          }));
          return {
            status: 'completed',
            imageReceipts: r,
            imageCleanup: { complete: true },
            usage: { inputTokens: 1, outputTokens: 1 },
            exitCode: 0,
            text: JSON.stringify({
              reviewedImages: r.map(i => i.id),
              improvementReviews: r.map(i => ({ imageId: i.id, status: 'reviewed', observation: 'x' })),
              opportunities: [],
              assessments: r.flatMap(i =>
                ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
                  imageId: i.id,
                  dimension,
                  status: 'pass',
                  observation: 'x',
                })),
              ),
              findings: [],
              summary: 'x',
              limits: ['x'],
            }),
          };
        }
        const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          exitCode: 0,
          text: JSON.stringify({
            findings: [],
            reviewedFiles: paths,
            reviewedObjectives: ['source', 'architecture', 'security'],
            summary: 'x',
          }),
        };
      },
    });
    return prompts;
  };
  const [withSignals] = await run(true);
  assert.match(withSignals, /Host-measured layout signals/);
  assert.match(
    withSignals,
    /root-1440x1000: layout\.emptyBlocks = 2 \(output#quote 476x17px; output#status 476x17px\)/,
  );
  assert.match(withSignals, /A count above zero is measured evidence of a visible flaw/);
  const [without] = await run(false);
  assert.doesNotMatch(without, /Host-measured layout signals/);
});
