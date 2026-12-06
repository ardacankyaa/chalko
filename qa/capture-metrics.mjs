import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  measureCaptureMetrics,
  contrastRatio,
  overlapArea,
  metricsPrompt,
  CAPTURE_METRIC_NAMES,
} from '../scripts/chalko/capture-metrics.mjs';
import { parseCaptureMetrics, parseCaptureMetricInfo, triageOpportunities } from '../scripts/chalko/visual-apply.mjs';
import { parseVisualOpportunities } from '../scripts/chalko/visual-opportunities.mjs';
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
/** Known defects: #aaa label (2.32:1), two 120x44 buttons overlapping 20x44, 20px and 30px targets, unnamed button, image without alt, two controls without focus change, 700px element in a 640px viewport. */
export const FIXTURE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Metric fixture</title><style>
*{box-sizing:border-box}body{margin:0;padding:16px;font:16px/1.4 system-ui;background:#fff;color:#111;min-height:420px}
.low{color:#aaa}.row{display:flex;gap:12px;align-items:center;margin:12px 0}.row button,.row a{border:1px solid #111;background:#eee;color:#111;font:16px system-ui;height:44px;width:100px;display:inline-block;text-align:center;line-height:42px}
.small{width:20px!important;height:20px!important}.tiny{width:30px!important;height:30px!important}
.noind,a.noind{outline:none}.noind:focus,.noind:focus-visible{outline:none}
.ring:focus-visible{outline:none;box-shadow:0 0 0 3px #0050d0}
.pair{position:absolute;top:340px;width:120px;height:44px;border:1px solid #111;background:#eee;color:#111;font:16px system-ui}.save{left:16px}.cancel{left:116px}
.wide{position:absolute;left:0;top:0;width:700px;height:3px;background:#0050d0}
.grad{background-image:linear-gradient(#fff,#eee);padding:4px;width:260px;color:#555}
</style><body><div class="wide"></div><h1>Account</h1><p class="low">Low contrast helper label</p><div class="grad">Gradient backed text is skipped</div>
<p>Read the <a href="#terms">terms</a> before saving.</p>
<div class="row"><button class="small" aria-label="Close">x</button><button class="tiny"></button><button class="noind">Plain</button><a class="noind" href="#x">Link</a><button class="ring">Ring</button></div>
<img src="${png}" width="40" height="40"><img src="${png}" width="40" height="40" alt="">
<button class="pair save">Save</button><button class="pair cancel">Cancel</button></body></html>`;
/** Real Chrome measurement of a fixture with known defects; the triage step uses synthetic opportunities and no model call. */
export async function verifyCaptureMetrics({ browser }) {
  await mkdir('artifacts', { recursive: true });
  const folder = resolve(await mkdtemp(join('artifacts', 'capture-metrics-')));
  const page = await browser.newPage({ viewport: { width: 640, height: 420 } }),
    errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.setContent(FIXTURE);
    const shot = join(folder, 'fixture.png');
    await page.screenshot({ path: shot, fullPage: true });
    const { metrics, metricInfo } = await measureCaptureMetrics(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(Object.keys(metrics).sort(), [...CAPTURE_METRIC_NAMES].sort());
    assert.deepEqual(parseCaptureMetrics(metrics), metrics);
    assert.deepEqual(Object.keys(parseCaptureMetricInfo(metricInfo, metrics)).sort(), Object.keys(metrics).sort());
    assert.equal(metrics['contrast.min'], Math.floor(contrastRatio([170, 170, 170], [255, 255, 255]) * 100) / 100);
    assert.equal(metrics['contrast.min'], 2.32);
    assert.equal(metrics['contrast.belowAA'], 1);
    assert.equal(metrics['contrast.skipped'], 1);
    assert.ok(metrics['contrast.sampled'] >= 5);
    const box = async s =>
      page.locator(s).evaluate(e => {
        const r = e.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
    assert.equal(metrics['overlap.area'], overlapArea(await box('.save'), await box('.cancel')));
    assert.equal(metrics['overlap.area'], 880);
    assert.equal(metrics['overlap.controls'], 8);
    assert.equal(metrics['targets.checked'], 7);
    assert.equal(metrics['targets.below24'], 1);
    assert.equal(metrics['targets.below44'], 2);
    assert.equal(metrics['targets.minSize'], 20);
    assert.equal(
      metrics['overflow.horizontal'],
      700 - (await page.evaluate(() => document.documentElement.clientWidth)),
    );
    assert.equal(metrics['images.checked'], 2);
    assert.equal(metrics['images.missingAlt'], 1);
    assert.equal(metrics['controls.checked'], 8);
    assert.equal(metrics['controls.unnamed'], 1);
    assert.equal(metrics['focus.checked'], 8);
    assert.equal(metrics['focus.noIndicator'], 2);
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    // Synthetic reviewer output over the measured values: only the host-evaluated checks decide selection.
    const receipt = [{ id: 'fixture', sha256: 'a'.repeat(64), width: 640, height: 420, bytes: 1 }],
      proposal = (title, check) => ({
        imageId: 'fixture',
        area: 'accessibility',
        priority: 'high',
        title,
        observation: 'Synthetic observation of the fixture.',
        userImpact: 'Hypothesized only.',
        proposal: 'Synthetic: ' + title,
        verification: { method: 'render-check', criterion: title, check },
        tradeoff: 'Synthetic.',
      });
    const parsed = parseVisualOpportunities(
      {
        improvementReviews: [{ imageId: 'fixture', status: 'reviewed', observation: 'Synthetic.' }],
        opportunities: [
          proposal('Raise label contrast to AA', { metric: 'contrast.min', op: '>=', value: 4.5 }),
          proposal('Remove horizontal overflow', { metric: 'overflow.horizontal', op: '<=', value: 0 }),
          proposal('Images keep alt text', { metric: 'images.missingAlt', op: '<=', value: 1 }),
          proposal('Separate overlapping controls', { metric: 'overlap.area', op: '==', value: 0 }),
          proposal('Measure something absent', { metric: 'layout.invented', op: '<=', value: 0 }),
        ],
      },
      receipt,
      { required: true },
    ).opportunities;
    const state = { revision: 'r1', findings: [], uiuxApplications: [] },
      visual = {
        status: 'passed',
        record: { scopeHash: 's', log: 'l', logHash: 'h' },
        review: { assessments: [], opportunities: parsed },
        capture: { metrics: { fixture: metrics } },
      };
    const selected = triageOpportunities(
      state,
      visual,
      { mode: 'auto', priorities: ['high', 'medium'], maxPerRound: 3 },
      [],
    );
    const byTitle = Object.fromEntries(state.uiuxApplications.map(r => [r.title, r.status]));
    assert.equal(byTitle['Images keep alt text'], 'rejected_already_satisfied');
    assert.equal(byTitle['Measure something absent'], 'not_machine_checkable');
    assert.deepEqual(
      selected.map(c => c.opportunity.title).sort(),
      ['Raise label contrast to AA', 'Remove horizontal overflow', 'Separate overlapping controls'].sort(),
    );
    const prompt = metricsPrompt({ fixture: metrics }, { fixture: metricInfo });
    assert.match(prompt, /contrast\.min = 2\.32 ratio \[/);
    assert.match(prompt, /do not propose that opportunity/);
    const report = {
      schema: 1,
      at: new Date().toISOString(),
      passed: true,
      syntheticAgents: true,
      providerCalls: 0,
      accountBacked: false,
      metrics,
      metricInfo,
      triage: byTitle,
      screenshot: 'fixture.png',
      scope:
        'Real Chrome measurement of a hand-made fixture with known defects plus host-side triage of synthetic opportunities. Not a measurement of any real product, native reviewer behavior or design quality.',
    };
    await writeFile(join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFile(
      'artifacts/capture-metrics-latest.json',
      JSON.stringify({ folder, passed: true, syntheticAgents: true }, null, 2) + '\n',
    );
    return {
      passed: true,
      checks: [
        'Real Chrome measures a fixture with a known low-contrast label, a button overlap, small targets, an unnamed control, a missing alt, missing focus indicators and overflow; synthetic opportunities are rejected as already satisfied or selected from those host values.',
      ],
      folder,
      metrics,
    };
  } finally {
    await page.close();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  try {
    console.log(JSON.stringify(await verifyCaptureMetrics({ browser }), null, 1));
  } finally {
    await browser.close();
  }
}
