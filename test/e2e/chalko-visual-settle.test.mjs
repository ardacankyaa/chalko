import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport, earlierVisualFindings } from '../../scripts/chalko/harness.mjs';
import { runUiCheck, browserUnavailable, UI_CAPTURE_PACKET } from '../../scripts/chalko/ui-check.mjs';
import { measuredContradiction, visualFindingId } from '../../scripts/chalko/visual-review.mjs';
import { parseAcceptArguments, acceptCommand, readAccepted } from '../../scripts/chalko/accept.mjs';
import { runGate } from '../../scripts/chalko/gate.mjs';
import { inspectRepository } from '../../scripts/chalko/repository.mjs';
// Synthetic fixtures: fake reviewers and a fake capture, plus one real-Chrome
// measurement when a browser is installed. Never provider or participant evidence.
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  changed = Buffer.concat([png, Buffer.from([0])]);
const sha = b => createHash('sha256').update(b).digest('hex'),
  DIMS = ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'];
const METRICS = {
  'contrast.min': 5.84,
  'contrast.belowAA': 0,
  'contrast.sampled': 33,
  'contrast.skipped': 0,
  'overlap.area': 0,
  'overlap.pinned': 0,
  'overlap.controls': 17,
  'targets.checked': 17,
  'targets.below24': 0,
  'targets.below44': 0,
  'targets.minSize': 47.64,
  'overflow.horizontal': 0,
  'images.checked': 7,
  'images.missingAlt': 0,
  'controls.checked': 17,
  'controls.unnamed': 0,
  'focus.checked': 17,
  'focus.noIndicator': 0,
};
const EKLE = [
  { text: 'Ekle', ratio: 5.49, need: 4.5, disabled: true },
  { text: 'Alışveriş listem', ratio: 14.2, need: 3 },
];
// The finding the model reviewer sent back although #53645A on #EDF1E9 is 5.50:1 and chalko:ui passed the same render.
const ekle = {
  imageId: 'root-390x900',
  dimension: 'readability',
  severity: 'medium',
  title: 'Disabled Ekle button label has low contrast',
  expected: 'The label stays legible, about 3:1 contrast or better, even when disabled.',
  actual: 'A muted green-grey label sits on a pale grey-green fill, so the label is faint.',
  reproduction: ['Open / at 390 px wide'],
};
const cramped = {
  imageId: 'root-390x900',
  dimension: 'layout',
  severity: 'medium',
  title: 'Category cards look cramped above the tab bar',
  expected: 'Cards have breathing room.',
  actual: 'Cards touch the tab bar.',
  reproduction: ['Open / at 390 px wide'],
};

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-settle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1><button disabled>Ekle</button></main></html>',
  );
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ visualReview: true }));
  return root;
}
/** A controllable capture and reviewer: w.images sets a view's PNG, w.texts/w.metrics the measurement, w.findings what the model reports. */
function world(root) {
  const w = {
    images: {},
    texts: EKLE,
    metrics: METRICS,
    findings: [],
    visuals: 0,
    prompts: [],
    views: ['root-1440x1000', 'root-390x900'],
  };
  w.capture = async ({ command }) => {
    const startedAt = new Date().toISOString(),
      revision = (await inspectRepository(root)).revision;
    await mkdir(join(root, '.chalko/captures'), { recursive: true });
    const views = [];
    for (const id of w.views) {
      const data = w.images[id] ?? png,
        path = '.chalko/captures/chalko-ui-' + id + '.png';
      await writeFile(join(root, path), data);
      views.push({ id, path, sha256: sha(data), metrics: w.metrics, texts: w.texts });
    }
    const captureText = JSON.stringify({
      schema: 1,
      producer: 'chalko:ui',
      revision,
      capturedAt: new Date().toISOString(),
      views,
    });
    await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
    return {
      command,
      status: 'passed',
      exitCode: 0,
      startedAt,
      finishedAt: new Date().toISOString(),
      output:
        'fixture capture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
    };
  };
  w.invokeAgent = async o => {
    if (o.purpose === 'visual-review') {
      w.visuals++;
      w.prompts.push(o.prompt);
      const imageReceipts = o.imageInputs.map(i => ({
          id: i.id,
          sha256: sha(i.data),
          width: 1,
          height: 1,
          bytes: i.data.length,
          mediaType: 'image/png',
        })),
        bad = new Set(w.findings.map(f => f.imageId + '|' + f.dimension));
      return {
        status: 'completed',
        imageReceipts,
        imageCleanup: { complete: true },
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: JSON.stringify({
          reviewedImages: imageReceipts.map(i => i.id),
          improvementReviews: imageReceipts.map(i => ({
            imageId: i.id,
            status: 'reviewed',
            observation: 'Synthetic coverage.',
          })),
          opportunities: [],
          assessments: imageReceipts.flatMap(i =>
            DIMS.map(dimension => ({
              imageId: i.id,
              dimension,
              status: bad.has(i.id + '|' + dimension) ? 'finding' : 'pass',
              observation: 'Fixture view examined.',
            })),
          ),
          findings: w.findings,
          summary: 'Fixture',
          limits: ['No live interaction.'],
        }),
      };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Fixture',
      }),
    };
  };
  return w;
}
async function audited(t) {
  const root = await project(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 20 }),
    w = world(root);
  assert.deepEqual(s.manifest.visualReview.views, w.views);
  w.run = async () => {
    await runTask(s, { executeCheck: w.capture, invokeAgent: w.invokeAgent });
    return statusReport(s);
  };
  w.edit = async n =>
    writeFile(
      join(root, 'index.html'),
      '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1><button disabled>Ekle</button><!-- ' +
        n +
        ' --></main></html>',
    );
  return { root, s, w };
}

test('a contrast finding that chalko:ui measured as passing on the same capture is set aside with the measured value and does not block Verified', async t => {
  const { w } = await audited(t);
  w.findings = [ekle];
  const report = await w.run();
  assert.equal(report.visualReview.status, 'passed', report.visualReview.reason);
  assert.deepEqual(report.visualReview.findings, []);
  const [aside] = report.visualReview.setAside;
  assert.equal(aside.reason, 'measurement');
  assert.equal(aside.title, ekle.title);
  assert.match(
    aside.detail,
    /"Ekle" 5\.49:1 \(disabled control\) \(AA needs 4\.5:1\); the finding asks for 3:1; no text on this view measured below AA/,
  );
  assert.equal(aside.id, visualFindingId('root-390x900', 'readability', sha(png)));
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
  await w.edit(1);
  w.findings = [];
  const samePixels = await w.run();
  assert.equal(samePixels.gate.status, 'Verified', samePixels.gate.reasons.join('; '));
  assert.equal(samePixels.visualReview.setAside[0].reason, 'measurement');
});
test('a contrast finding about text chalko:ui did not sample is still sent back', async t => {
  const { w } = await audited(t);
  w.findings = [ekle];
  w.texts = [{ text: 'Alışveriş listem', ratio: 14.2, need: 3 }];
  const report = await w.run();
  assert.equal(report.visualReview.status, 'findings');
  assert.equal(report.visualReview.findings[0].title, ekle.title);
  assert.deepEqual(report.visualReview.setAside, []);
  assert.notEqual(report.gate.status, 'Verified');
});
test('only claims chalko:ui measured, on the named element and with nothing unmeasured in the title, are contradicted', () => {
  const m = METRICS;
  assert.match(measuredContradiction(ekle, m, EKLE), /"Ekle" 5\.49:1/);
  assert.equal(measuredContradiction(ekle, m, []), null, 'no sample for the label');
  assert.equal(
    measuredContradiction(ekle, { ...m, 'contrast.skipped': 2 }, EKLE),
    null,
    'some text was not measurable',
  );
  assert.equal(measuredContradiction(ekle, { ...m, 'contrast.belowAA': 1 }, EKLE), null, 'some text failed AA');
  assert.equal(
    measuredContradiction({ ...ekle, expected: 'At least 7:1 (AAA).' }, m, EKLE),
    null,
    'the finding asks for more than was measured',
  );
  assert.equal(
    measuredContradiction({ ...ekle, title: 'Disabled Ekle label is small and low contrast' }, m, EKLE),
    null,
    'size is not measured',
  );
  assert.equal(
    measuredContradiction({ ...ekle, title: 'Ekle icon has low contrast' }, m, EKLE),
    null,
    'icons are not text',
  );
  assert.equal(measuredContradiction({ ...ekle, title: 'Helper text is faint' }, m, EKLE), null, 'no measurable claim');
  assert.match(
    measuredContradiction(
      { ...ekle, title: 'Low contrast on the button', actual: 'The "Ekle" label is pale.' },
      m,
      EKLE,
    ),
    /"Ekle"/,
    'a quoted label matches',
  );
  assert.equal(
    measuredContradiction({ ...ekle, title: 'Low contrast on the "Kaydet" button', actual: 'Pale.' }, m, EKLE),
    null,
    'the quoted label was not sampled',
  );
  const page = {
    imageId: 'v',
    dimension: 'layout',
    severity: 'medium',
    title: 'Page scrolls horizontally on mobile',
    expected: 'No sideways scroll.',
    actual: 'Content is wider than the screen.',
    reproduction: ['x'],
  };
  assert.match(measuredContradiction(page, m, []), /overflow\.horizontal = 0 px/);
  assert.equal(measuredContradiction(page, { ...m, 'overflow.horizontal': 12 }, []), null);
  assert.equal(
    measuredContradiction({ ...page, title: 'Product table overflows horizontally' }, m, []),
    null,
    'an inner container is not measured',
  );
  const tap = { ...page, title: 'Tap targets are too small' };
  assert.match(measuredContradiction(tap, m, []), /targets\.below44 = 0 of 17/);
  assert.equal(measuredContradiction(tap, { ...m, 'targets.below44': 3 }, []), null);
  assert.equal(
    measuredContradiction({ ...page, title: 'Buttons overlap each other' }, { ...m, 'overlap.pinned': 40 }, []),
    null,
    'pinned occlusion was measured',
  );
  assert.match(
    measuredContradiction({ ...page, title: 'Icon buttons have no accessible name' }, m, []),
    /controls\.unnamed = 0/,
  );
  assert.equal(measuredContradiction(page, undefined, []), null, 'nothing measured on this view');
  assert.equal(measuredContradiction(cramped, m, EKLE), null);
});
test('the real UI check samples disabled labels without counting them against AA, so the Ekle claim can be checked', async t => {
  if (browserUnavailable()) {
    t.skip('no browser');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-settle-chrome-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>List</title><body style="background:#fff;color:#111;font:16px sans-serif"><main><h1>Alışveriş listem</h1><button disabled style="background:#EDF1E9;color:#53645A;border:0;min-height:52px;min-width:105px;font-size:16px">Ekle</button><div role="button" aria-disabled="true" style="background:#EDF1E9;color:#53645A;min-height:48px">Sil</div></main></body></html>',
  );
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: { viewports: [[390, 844]] } }));
  const result = await runUiCheck(root);
  assert.equal(result.passed, true, result.text);
  const view = JSON.parse(await readFile(join(root, UI_CAPTURE_PACKET), 'utf8')).views[0];
  assert.deepEqual(
    view.texts.find(x => x.text === 'Ekle'),
    { text: 'Ekle', ratio: 5.49, need: 4.5, disabled: true },
  );
  assert.deepEqual(
    view.texts.find(x => x.text === 'Sil'),
    { text: 'Sil', ratio: 5.49, need: 4.5, disabled: true },
    'aria-disabled text is measured and flagged',
  );
  assert.equal(view.metrics['contrast.sampled'], 2, 'the natively disabled label stays out of the AA metrics');
  assert.match(
    measuredContradiction({ ...ekle, imageId: view.id }, view.metrics, view.texts),
    /"Ekle" 5\.49:1 \(disabled control\)/,
  );
});
test('the gate allows a stop whose only visual finding the measurement contradicts and lists it for the human', async t => {
  const root = await project(t),
    w = world(root);
  w.findings = [ekle];
  const stop = { session_id: 's1', transcript_path: 't', cwd: root, hook_event_name: 'Stop', stop_hook_active: false };
  const run = await runGate({
    harness: 'claude',
    input: stop,
    root,
    options: { trustChecks: true },
    deps: {
      env: {},
      taskDeps: { executeCheck: w.capture, invokeAgent: w.invokeAgent },
      regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    },
  });
  assert.equal(run.decision, 'allow', run.reason);
  assert.equal(run.kind, 'verified', run.message);
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(
    md,
    /## Visual findings set aside\n- \[medium\] Visual root-390x900\/readability: Disabled Ekle button label has low contrast - contradicted by measurement: chalko:ui measured "Ekle" 5\.49:1/,
  );
  assert.match(md, /1 visual finding\(s\) were not sent to the agent/);
});

test('a demonstrated visual finding blocks both orders of conflicting reviews until pixels or criteria change', async t => {
  const { root, s, w } = await audited(t);
  const first = await w.run();
  assert.equal(first.visualReview.status, 'passed');
  assert.equal(w.visuals, 1);
  await w.edit(1);
  w.findings = [cramped];
  const second = await w.run();
  assert.equal(w.visuals, 2, 'a source change re-runs the review on the same pixels');
  assert.equal(second.visualReview.status, 'findings');
  assert.equal(second.visualReview.findings[0].title, cramped.title);
  assert.deepEqual(second.visualReview.findings[0].reviewConflict, {
    passingRevision: first.gate.revision,
    findingRevision: second.gate.revision,
  });
  assert.deepEqual(second.visualReview.setAside, []);
  assert.notEqual(second.gate.status, 'Verified');
  await w.edit(2);
  w.findings = [];
  const third = await w.run();
  assert.equal(third.visualReview.status, 'findings');
  assert.equal(
    third.visualReview.assessments.find(a => a.imageId === cramped.imageId && a.dimension === cramped.dimension).status,
    'finding',
    'settled evidence cannot mark an application verified on the newer raw pass',
  );
  assert.deepEqual(third.visualReview.findings[0].reviewConflict, {
    passingRevision: third.gate.revision,
    findingRevision: second.gate.revision,
  });
  const { revision, log, logHash } = s.visualReviews[1];
  assert.deepEqual(
    third.visualReview.findings[0].findingEvidence,
    { revision, log, logHash },
    'retained evidence points to the defect log, not the latest pass',
  );
  assert.notEqual(
    (await statusReport(s)).gate.status,
    'Verified',
    'existing review logs must recompute the settled verdict',
  );
  assert.equal(w.visuals, 3, 'a status read does not call a reviewer');
  const id = visualFindingId('root-390x900', 'layout', sha(png)),
    out = sink();
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root]), root },
      { stdin: { isTTY: false }, stdout: out, stderr: sink() },
    ),
    0,
  );
  assert.ok(out.text.includes(id), 'the operator can explicitly accept a finding retained from an earlier review');
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', id]), root },
      { stdin: { isTTY: true }, stdout: sink(), stderr: sink() },
    ),
    0,
  );
  s.accepted = await readAccepted(root);
  const accepted = await statusReport(s);
  assert.equal(accepted.gate.status, 'Verified', accepted.gate.reasons.join('; '));
  assert.equal(accepted.visualReview.setAside[0].reason, 'accepted');
  s.accepted = [];
  await w.edit(3);
  w.images['root-390x900'] = changed;
  const moved = await w.run();
  assert.equal(moved.visualReview.status, 'passed', 'changed pixels are judged afresh');
  w.images = {};
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ visualReview: { criteria: 'Check the declared screens for consistency and readability.' } }),
  );
  const changedCriteria = await w.run();
  assert.equal(
    changedCriteria.visualReview.status,
    'passed',
    'a changed policy does not reuse a former finding even on identical pixels',
  );
  assert.deepEqual(changedCriteria.visualReview.findings, []);
});
test('missing historical evidence cannot make a same-pixel visual defect Verified', async t => {
  const { root, s, w } = await audited(t);
  w.findings = [cramped];
  const first = await w.run();
  assert.equal(first.visualReview.status, 'findings');
  await w.edit(1);
  w.findings = [];
  assert.equal((await w.run()).visualReview.status, 'findings');
  await writeFile(join(root, s.visualReviews[0].log), '{}');
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'incomplete');
  assert.match(report.visualReview.reason, /previous visual finding.*evidence/i);
  assert.notEqual(report.gate.status, 'Verified');
  await w.run();
  assert.equal(w.visuals, 2, 'a clean re-review cannot recreate the missing historical evidence');
});
test('deleting the earlier visual review from the checkpoint cannot drop its same-pixel finding', async t => {
  const { root, s, w } = await audited(t);
  w.findings = [cramped];
  assert.equal((await w.run()).visualReview.status, 'findings');
  await w.edit(1);
  w.findings = [];
  assert.equal((await w.run()).visualReview.status, 'findings');
  s.visualReviews = s.visualReviews.slice(-1);
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'findings', 'the history is sealed into the current review');
  assert.equal(report.visualReview.findings[0].title, cramped.title);
  assert.notEqual(report.gate.status, 'Verified');
  await rm(join(root, s.visualReviews[0].log));
  await w.edit(2);
  assert.equal(
    (await w.run()).visualReview.status,
    'findings',
    'another recapture carries signed history even if the carrier log is gone',
  );
  s.visualReviews = s.visualReviews.slice(-1);
  const latest = await statusReport(s);
  assert.equal(latest.visualReview.findings[0].title, cramped.title);
  assert.notEqual(latest.gate.status, 'Verified');
});
test('repeated clean recaptures retain bounded pass history for unchanged screenshots', async t => {
  const { s, w } = await audited(t);
  s.options.maxAgentCalls = 60;
  for (let revision = 1; revision <= 8; revision++) {
    await w.edit(revision);
    assert.equal((await w.run()).visualReview.status, 'passed');
  }
  const history = s.visualReviews.at(-1).boundHistory;
  assert.equal(history.length, 1);
  assert.equal(history[0].assessments.length, w.views.length * DIMS.length);
  assert.ok(history[0].assessments.every(entry => entry.observation === undefined));
  assert.ok(Buffer.byteLength(JSON.stringify(history)) < 2000);
});
test('authenticated history fragments for two views reunite when both views return', async t => {
  const { s, w } = await audited(t);
  const desktop = { ...cramped, imageId: 'root-1440x1000', title: 'The desktop cards overlap' };
  w.findings = [cramped, desktop];
  await w.run();
  w.findings = [];
  w.images = { 'root-1440x1000': changed };
  await w.edit(1);
  await w.run();
  w.images = { 'root-390x900': changed };
  await w.edit(2);
  await w.run();
  s.visualReviews = s.visualReviews.slice(1);
  w.images = {};
  await w.edit(3);
  const report = await w.run();
  assert.deepEqual(new Set(report.visualReview.findings.map(f => f.title)), new Set([cramped.title, desktop.title]));
  assert.notEqual(report.gate.status, 'Verified');
});
test('checkpoint metadata cannot inject historical visual findings into an authenticated clean result', async t => {
  const { s, w } = await audited(t);
  await w.run();
  await w.edit(1);
  await w.run();
  s.visualReviews[0].visualReview.findings.push(cramped);
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
  assert.deepEqual(report.visualReview.findings, []);
});
test('conflicting visual evidence cannot become session Verified via an unchanged screenshot', async t => {
  const root = await project(t),
    w = world(root);
  const stop = session_id => ({
    session_id,
    transcript_path: 't',
    cwd: root,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  });
  const deps = {
    env: {},
    taskDeps: { executeCheck: w.capture, invokeAgent: w.invokeAgent },
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
  };
  const run = async session =>
    runGate({ harness: 'claude', input: stop(session), root, options: { trustChecks: true }, deps });
  assert.equal((await run('old')).kind, 'verified');
  await writeFile(
    join(root, 'index.html'),
    (await readFile(join(root, 'index.html'), 'utf8')) + '<!-- unrelated change -->',
  );
  w.findings = [cramped];
  const result = await run('new');
  assert.equal(result.decision, 'continue');
  assert.match(result.reason, /Category cards look cramped/);
  assert.match(result.reason, /same screenshot/i);
});
test('a first finding with no earlier review of the same pixels still blocks', async t => {
  const { w } = await audited(t);
  w.findings = [cramped];
  const report = await w.run();
  assert.equal(report.visualReview.status, 'findings');
  assert.notEqual(report.gate.status, 'Verified');
});
test('the reviewer is not shown earlier findings for pixels a review has already judged', () => {
  const receipts = (view, hash) => [{ id: view, sha256: hash }];
  const state = {
    visualReviews: [
      {
        visualReview: {
          imageReceipts: receipts('root-390x844', 'old'),
          findings: [
            {
              imageId: 'root-390x844',
              dimension: 'readability',
              severity: 'medium',
              title: 'Disabled Ekle button has very low text contrast',
              expected: 'Legible label',
            },
          ],
        },
      },
      { visualReview: { imageReceipts: receipts('root-390x844', 'new'), findings: [] } },
    ],
  };
  assert.equal(
    earlierVisualFindings(state, receipts('root-390x844', 'new')),
    '',
    'the current pixels were already reviewed after the fix',
  );
  assert.match(
    earlierVisualFindings({ visualReviews: [state.visualReviews[0]] }, receipts('root-390x844', 'new')),
    /very low text contrast/,
    'first review of the changed pixels keeps the guard',
  );
  assert.equal(
    earlierVisualFindings({ visualReviews: [state.visualReviews[0]] }, receipts('root-390x844', 'old')),
    '',
    'unchanged pixels are judged afresh',
  );
  assert.match(earlierVisualFindings(state), /very low text contrast/, 'without receipts the old listing is kept');
});
const sink = () => {
  const s = {
    text: '',
    write(x) {
      s.text += x;
    },
  };
  return s;
};
test('a person accepts a visual finding once, from a terminal only, for its exact screenshot', async t => {
  const { root, s, w } = await audited(t);
  w.findings = [cramped];
  assert.equal((await w.run()).visualReview.status, 'findings');
  const id = visualFindingId('root-390x900', 'layout', sha(png)),
    out = sink(),
    err = sink();
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root]), root },
      { stdin: { isTTY: false }, stdout: out, stderr: err },
    ),
    0,
  );
  assert.match(
    out.text,
    new RegExp('Current visual findings[^\\n]*\\n  ' + id + '  \\[medium\\] root-390x900/layout  ' + cramped.title),
  );
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', id]), root },
      { stdin: { isTTY: false }, stdout: sink(), stderr: err },
    ),
    2,
    'not from an agent or a pipe',
  );
  assert.deepEqual(await readAccepted(root), []);
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', id]), root },
      { stdin: { isTTY: true }, stdout: sink(), stderr: sink() },
    ),
    0,
  );
  const saved = await readAccepted(root);
  assert.deepEqual(
    saved.map(({ acceptedAt, ...a }) => a),
    [
      {
        id,
        kind: 'visual',
        viewId: 'root-390x900',
        dimension: 'layout',
        imageHash: sha(png),
        severity: 'medium',
        title: cramped.title,
      },
    ],
  );
  s.accepted = saved;
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed');
  assert.equal(report.visualReview.setAside[0].reason, 'accepted');
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
  await w.edit(1);
  w.images['root-390x900'] = changed;
  const reopened = await w.run();
  assert.equal(reopened.visualReview.status, 'findings', 'a changed screen re-opens the accepted finding');
});
test('the gate pins a visual acceptance at the first stop and the report says how to accept a visual finding', async t => {
  const root = await project(t),
    w = world(root);
  w.findings = [cramped];
  const stop = (session, active) => ({
    session_id: session,
    transcript_path: 't',
    cwd: root,
    hook_event_name: 'Stop',
    stop_hook_active: active,
  });
  const deps = {
    env: {},
    taskDeps: { executeCheck: w.capture, invokeAgent: w.invokeAgent },
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
  };
  const first = await runGate({
    harness: 'claude',
    input: stop('s1', false),
    root,
    options: { trustChecks: true },
    deps,
  });
  assert.equal(first.decision, 'continue');
  assert.match(first.reason, /Category cards look cramped/);
  const id = visualFindingId('root-390x900', 'layout', sha(png));
  let md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, new RegExp('Category cards look cramped above the tab bar\\..*\\(id ' + id + '\\)'));
  assert.match(
    md,
    /accept ".*" --list, then --all or --id ID\. A visual finding is accepted only for its view and exact screenshot/,
  );
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', id]), root },
      { stdin: { isTTY: true }, stdout: sink(), stderr: sink() },
    ),
    0,
  );
  const again = await runGate({
    harness: 'claude',
    input: stop('s1', true),
    root,
    options: { trustChecks: true },
    deps,
  });
  assert.notEqual(again.kind, 'verified', 'an acceptance written during the session waits for the next one');
  const next = await runGate({
    harness: 'claude',
    input: stop('s2', false),
    root,
    options: { trustChecks: true },
    deps,
  });
  assert.equal(next.kind, 'verified', next.message);
  md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(
    md,
    /## Visual findings set aside\n- \[medium\] Visual root-390x900\/layout: Category cards look cramped above the tab bar - accepted by you/,
  );
});
