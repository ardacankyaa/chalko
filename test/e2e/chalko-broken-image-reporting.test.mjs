import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseMediaSummary } from '../../scripts/chalko/capture-metrics.mjs';
import {
  runUiCheck,
  parseUiConfig,
  formatReport,
  browserUnavailable,
  UI_CHECK_ID,
  UI_CAPTURE_PACKET,
} from '../../scripts/chalko/ui-check.mjs';
import { readVisualCapture, visualSummary } from '../../scripts/chalko/visual-phase.mjs';
import { createTask, statusReport } from '../../scripts/chalko/harness.mjs';
import { harnessCheckEvidence } from '../support/sealed-evidence.mjs';

const chrome = browserUnavailable();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = v => createHash('sha256').update(v).digest('hex');
const viewConfig = () => parseUiConfig({ static: '.', viewports: [[800, 600]] });

async function makeSite(t, html, extraFiles = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-broken-img-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Images</title><body>' + html + '</body></html>',
  );
  for (const [name, content] of Object.entries(extraFiles)) {
    await writeFile(join(root, name), content);
  }
  return root;
}

async function runWithUiStatus(t, root) {
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: { static: '.', viewports: [[800, 600]] } }));
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  const result = await runUiCheck(root, { config: viewConfig() });
  const logRel = '.chalko/logs/chalko-ui.json';
  const logBody = JSON.stringify({
    checkId: UI_CHECK_ID,
    status: result.passed ? 'passed' : 'failed',
    exitCode: result.passed ? 0 : 1,
  });
  await mkdir(join(root, '.chalko/logs'), { recursive: true });
  await writeFile(join(root, logRel), logBody);
  const check = state.manifest.checks.find(c => c.id === UI_CHECK_ID);
  state.evidence.push(
    await harnessCheckEvidence(state, {
      checkId: UI_CHECK_ID,
      command: check.command,
      status: result.passed ? 'passed' : 'failed',
      exitCode: result.passed ? 0 : 1,
      revision: state.revision,
      endRevision: state.revision,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      log: logRel,
      logHash: sha(logBody),
      // The built-in UI check consumes added journeys, so its evidence names the journey set it ran against (as harness.mjs runCheck does).
      ...(check.journeys === true ? { journeysHash: check.journeysHash, endJourneysHash: check.journeysHash } : {}),
    }),
  );
  return { result, report: await statusReport(state) };
}

test(
  'visible completed broken <img> (data URI / source-less) is reported once as a layout defect and not as incomplete media',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await makeSite(
      t,
      '<main><h1>Catalog</h1><img id="hero" src="data:image/png;base64,AAAA" alt="" width="80" height="80"></main>',
    );
    const { result, report } = await runWithUiStatus(t, root);

    assert.equal(result.passed, true, result.text);
    assert.equal(result.views[0].metrics['layout.emptyBlocks'], 1);
    assert.match(result.views[0].examples['layout.emptyBlocks'][0], /broken image 80x80px/);
    assert.equal(result.views[0].media.brokenImages, 1);
    assert.equal(result.views[0].media.brokenLayoutImages, 1);
    assert.equal(result.views[0].media.incompleteImages, 0);
    assert.equal(result.views[0].media.unloadedImages, 0);
    assert.equal(result.brokenImages, 1);
    assert.equal(result.incompleteImages, 0);
    assert.equal(result.unloadedImages, 0);
    assert.ok(
      !result.coverageLimits.some(l => /Incomplete media load/i.test(l)),
      JSON.stringify(result.coverageLimits),
    );
    assert.doesNotMatch(result.text, /remained (?:unloaded|incomplete)/i);

    assert.equal(report.scopeCoverage.uiUnloadedImages, 0);
    assert.equal(report.scopeCoverage.uiIncompleteImages, 0);
    assert.equal(report.scopeCoverage.uiBrokenImages, 1);
    assert.doesNotMatch(report.gate.scope, /unloaded|incomplete.*<img>/i);
    assert.ok(!report.coverageLimits.some(c => c.jobId === 'ui-check' && /Incomplete media load/i.test(c.limit)));
  },
);

test(
  'same-origin 404 broken <img> preserves failedRequests threshold failure and layout defect without incomplete-media duplication',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await makeSite(
      t,
      '<main><h1>Catalog</h1><img id="hero" src="/missing-hero.png" alt="Hero" width="80" height="80"></main>',
    );
    const { result, report } = await runWithUiStatus(t, root);

    assert.equal(result.passed, false, 'same-origin 404 threshold remains enforced');
    assert.ok(result.views[0].problems.some(p => p.key === 'failedRequests'));
    assert.equal(result.views[0].metrics['layout.emptyBlocks'], 1);
    assert.equal(result.views[0].media.brokenImages, 1);
    assert.equal(result.views[0].media.brokenLayoutImages, 1);
    assert.equal(result.views[0].media.incompleteImages, 0);
    assert.equal(result.unloadedImages, 0);
    assert.ok(
      !result.coverageLimits.some(l => /Incomplete media load/i.test(l)),
      JSON.stringify(result.coverageLimits),
    );
    assert.doesNotMatch(result.text, /remained (?:unloaded|incomplete)/i);
    assert.equal(report.scopeCoverage.uiUnloadedImages, 0);
    assert.equal(report.scopeCoverage.uiBrokenImages, 1);
  },
);

test(
  'incomplete/lazy <img> remains an explicit media coverage limit without counting as a layout defect',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await makeSite(
      t,
      '<main><h1>Catalog</h1><div style="height:6000px"></div><img loading="lazy" src="/lazy-missing.png" alt="Lazy" width="40" height="40"></main>',
    );
    const { result, report } = await runWithUiStatus(t, root);

    assert.equal(result.passed, true, result.text);
    assert.equal(result.views[0].metrics['layout.emptyBlocks'], 0);
    assert.equal(result.views[0].media.brokenImages, 0);
    assert.equal(result.views[0].media.incompleteImages, 1);
    assert.equal(result.views[0].media.unloadedImages, 1);
    assert.equal(result.brokenImages, 0);
    assert.equal(result.incompleteImages, 1);
    assert.equal(result.unloadedImages, 1);
    assert.ok(
      result.coverageLimits.some(l => /Incomplete media load: 1 of 1/i.test(l)),
      JSON.stringify(result.coverageLimits),
    );
    assert.match(result.text, /Coverage limit: 1 rendered <img> element\(s\) remained incomplete/);

    assert.equal(report.scopeCoverage.uiUnloadedImages, 1);
    assert.equal(report.scopeCoverage.uiIncompleteImages, 1);
    assert.equal(report.scopeCoverage.uiBrokenImages, 0);
    assert.match(report.gate.scope, /1 incomplete <img>/i);
    assert.ok(
      report.coverageLimits.some(c => c.jobId === 'ui-check' && /Incomplete media load: 1 of 1/i.test(c.limit)),
    );
  },
);

test(
  'mixed page separates loaded, completed broken, and lazy incomplete images cleanly',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await makeSite(
      t,
      '<main><h1>Shop</h1><img src="/ok.png" alt="OK" width="40" height="40"><img src="data:image/png;base64,AAAA" alt="Broken" width="80" height="80"><div style="height:6000px"></div><img loading="lazy" src="/lazy.png" alt="Lazy" width="40" height="40"></main>',
      { 'ok.png': png },
    );
    const result = await runUiCheck(root, { config: viewConfig() });

    assert.equal(result.passed, true, result.text);
    assert.equal(result.views[0].metrics['layout.emptyBlocks'], 1);
    assert.deepEqual(
      {
        totalImages: result.views[0].media.totalImages,
        loadedImages: result.views[0].media.loadedImages,
        brokenImages: result.views[0].media.brokenImages,
        brokenLayoutImages: result.views[0].media.brokenLayoutImages,
        incompleteImages: result.views[0].media.incompleteImages,
      },
      { totalImages: 3, loadedImages: 1, brokenImages: 1, brokenLayoutImages: 1, incompleteImages: 1 },
    );
    assert.ok(
      result.coverageLimits.some(l => /Incomplete media load: 1 of 3/i.test(l)),
      JSON.stringify(result.coverageLimits),
    );
    assert.match(result.text, /Coverage limit: 1 rendered <img> element\(s\) remained incomplete/);
    const packet = JSON.parse(await readFile(join(root, UI_CAPTURE_PACKET), 'utf8'));
    assert.equal(packet.views[0].media.brokenImages, 1);
    assert.equal(packet.views[0].media.incompleteImages, 1);
    assert.equal(packet.views[0].media.brokenSources, undefined);
    assert.equal(packet.views[0].media.unloadedSources, undefined);
  },
);

test(
  'collapsed broken <img> inside a bordered empty card counts as a layout defect and not incomplete media',
  { skip: chrome ?? false, timeout: 120000 },
  async t => {
    const root = await makeSite(
      t,
      '<style>*{box-sizing:border-box}.card{border:1px solid #111;width:140px;min-height:90px}</style><main><h1>Card</h1><div class="card" id="logo-card"><img src="data:image/png;base64,AAAA" alt=""></div></main>',
    );
    const result = await runUiCheck(root, { config: viewConfig() });

    assert.equal(result.passed, true, result.text);
    assert.equal(result.views[0].metrics['layout.emptyBlocks'], 1);
    assert.match(result.views[0].examples['layout.emptyBlocks'][0], /^div#logo-card 140x90px$/);
    assert.equal(result.views[0].media.brokenImages, 1);
    assert.equal(result.views[0].media.brokenLayoutImages, 1);
    assert.equal(result.views[0].media.incompleteImages, 0);
    assert.equal(result.unloadedImages, 0);
    assert.ok(!result.coverageLimits.some(l => /Incomplete media load/i.test(l)));
  },
);

test('legacy ui-check and capture packet media fields remain readable and preserve coverage limits', async t => {
  const legacyText = formatReport({
    target: 'static . via http://127.0.0.1:1',
    routes: ['/'],
    viewports: [[800, 600]],
    views: [
      {
        route: '/',
        viewport: [800, 600],
        problems: [],
        media: { totalImages: 2, loadedImages: 1, unloadedImages: 1, unloadedSources: ['a.png'] },
      },
    ],
    loosened: [],
    error: null,
  });
  assert.match(legacyText, /Coverage limit: 1 rendered <img> element\(s\) remained/);

  const root = await mkdtemp(join(tmpdir(), 'chalko-legacy-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Legacy</title><h1>Legacy</h1></html>',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'ui.mjs'] }],
      visualReview: { packet: UI_CAPTURE_PACKET, views: ['root-800x600'], criteria: 'Check layout.' },
    }),
  );
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const startedAt = new Date().toISOString();
  await mkdir(join(root, '.chalko/captures'), { recursive: true });
  await mkdir(join(root, '.chalko/ui'), { recursive: true });
  await mkdir(join(root, '.chalko/logs'), { recursive: true });
  const shotRel = '.chalko/captures/chalko-ui-root-800x600.png';
  await writeFile(join(root, shotRel), png);
  const packet = {
    schema: 1,
    producer: UI_CHECK_ID,
    revision: state.revision,
    capturedAt: new Date().toISOString(),
    unloadedImages: 2,
    coverageLimits: ['Incomplete media load: 2 of 2 rendered <img> element(s) did not finish loading.'],
    views: [{ id: 'root-800x600', path: shotRel, sha256: sha(png) }],
  };
  await writeFile(join(root, UI_CAPTURE_PACKET), JSON.stringify(packet));
  await writeFile(
    join(root, '.chalko/ui/ui-check.json'),
    JSON.stringify({
      schema: 1,
      check: UI_CHECK_ID,
      unloadedImages: 2,
      coverageLimits: packet.coverageLimits,
      views: [],
    }),
  );
  const logBody = JSON.stringify({ checkId: 'runtime-ui', status: 'passed', exitCode: 0 });
  const logRel = '.chalko/logs/runtime-ui.json';
  await writeFile(join(root, logRel), logBody);
  state.evidence.push(
    await harnessCheckEvidence(state, {
      checkId: 'runtime-ui',
      command: ['node', 'ui.mjs'],
      status: 'passed',
      exitCode: 0,
      revision: state.revision,
      endRevision: state.revision,
      startedAt,
      finishedAt: new Date().toISOString(),
      log: logRel,
      logHash: sha(logBody),
    }),
  );

  const capture = await readVisualCapture(state, state.manifest, async () => true);
  assert.equal(capture.unloadedImages, 2);
  const summary = visualSummary({ status: 'pending', capture }, state.manifest);
  assert.equal(summary.interactionEvidence.unloadedImages, 2);

  const report = await statusReport(state);
  assert.equal(report.scopeCoverage.uiUnloadedImages, 2);
  assert.match(report.gate.scope, /2 unloaded <img> element\(s\)/);
  assert.ok(report.coverageLimits.some(c => c.jobId === 'ui-check' && /Incomplete media load: 2 of 2/i.test(c.limit)));

  const legacySummary = parseMediaSummary({
    totalImages: 2,
    loadedImages: 1,
    unloadedImages: 1,
    unloadedSources: ['a.png'],
  });
  assert.equal(legacySummary.incompleteImages, 1);
  assert.deepEqual(legacySummary.incompleteSources, ['a.png']);
  assert.deepEqual(legacySummary.unloadedSources, ['a.png']);

  const guardedText = formatReport({
    target: 'static . via http://127.0.0.1:1',
    routes: ['/'],
    viewports: [[800, 600]],
    views: [{ route: '/', viewport: [800, 600], problems: [], media: { incompleteImages: -1, unloadedImages: 2 } }],
    loosened: [],
    error: null,
  });
  assert.match(guardedText, /Coverage limit: 2 rendered <img> element\(s\) remained/);

  // Partial ui-check.json (brokenImages only) still falls back to capture packet unloadedImages without dropping brokenImages
  await writeFile(
    join(root, '.chalko/ui/ui-check.json'),
    JSON.stringify({ schema: 1, check: UI_CHECK_ID, brokenImages: 3, views: [] }),
  );
  const partialReport = await statusReport(state);
  assert.equal(partialReport.scopeCoverage.uiBrokenImages, 3);
  assert.equal(partialReport.scopeCoverage.uiUnloadedImages, 2);
});
