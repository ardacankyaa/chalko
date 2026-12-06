import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  createTask,
  runTask,
  loadTask,
  saveTask,
  statusReport,
  repairCallReserve,
} from '../scripts/chalko/harness.mjs';
// The fix-mode budget plan must reserve exactly what the loop's repair and visual-diagnosis gates require, so a resumed task the plan
// lets through is never stopped at a reserve, and one it refuses could not have repaired with that budget. Every capture and provider
// response below is synthetic: no browser, model or account call.
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = s => createHash('sha256').update(s).digest('hex');
const broken = '.action-secondary { transform: translateX(-80px); }\n',
  fixed = '.action-secondary { transform: translateX(0px); }\n';
const opportunity = {
  imageId: 'desktop',
  area: 'efficiency',
  priority: 'medium',
  title: 'Make action targets easier to tap',
  observation: 'Synthetic fixture observation.',
  userImpact: 'Hypothesized only; not measured.',
  proposal: 'Set a 44px minimum action height.',
  verification: { method: 'render-check', criterion: 'Captured actions are at least 44px tall without overlap.' },
  tradeoff: 'Synthetic tradeoff.',
};
const past = () => new Date(Date.now() - 1000).toISOString();
async function project(t, { style = broken, failingCheck = false, improveUX = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-reserve-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'style.css'), style);
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'runtime-ui', command: ['node', 'capture.mjs'] },
        ...(failingCheck ? [{ id: 'unit', command: ['node', 'unit.mjs'] }] : []),
      ],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['desktop'],
        criteria: 'Both action buttons must remain distinct.',
      },
    }),
  );
  return createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 40,
    repairStrategy: 'proposal',
    improveUX,
  });
}
function provider(s, { sourceFinding = false, opportunities = [] } = {}) {
  const seen = { reviews: 0, repairSteps: [] };
  return {
    seen,
    deps: {
      executeCheck: async ({ command }) => {
        const at = new Date().toISOString();
        if (command[1] === 'unit.mjs')
          return {
            command,
            status: 'failed',
            exitCode: 1,
            startedAt: at,
            finishedAt: at,
            output: 'Synthetic failing unit check.',
          };
        await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
        await writeFile(join(s.root, '.chalko/captures/desktop.png'), png);
        const captureText = JSON.stringify({
          schema: 1,
          revision: s.revision,
          capturedAt: at,
          views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(png) }],
        });
        await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
        return {
          command,
          status: 'passed',
          exitCode: 0,
          startedAt: at,
          finishedAt: at,
          output:
            'Synthetic fixture capture.' +
            '\n' +
            'CHALKO_CAPTURE_SHA256 ' +
            createHash('sha256').update(captureText).digest('hex'),
        };
      },
      invokeAgent: async o => {
        const usage = { inputTokens: 10, outputTokens: 5 };
        // The step after the reserve gates: record it and stop there with an elapsed provider wait.
        if (['visual-diagnosis', 'edit-proposal'].includes(o.purpose)) {
          seen.repairSteps.push(o.purpose);
          return { status: 'quota', providerInvoked: false, reason: 'rate_limit', retryAt: past(), text: '' };
        }
        seen.reviews++;
        if (o.purpose === 'visual-review') {
          const bad = (await readFile(join(s.root, 'style.css'), 'utf8')) === broken;
          return {
            status: 'completed',
            usage,
            imageCleanup: { complete: true },
            imageReceipts: [{ id: 'desktop', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
            text: JSON.stringify({
              reviewedImages: ['desktop'],
              improvementReviews: [
                { imageId: 'desktop', status: 'reviewed', observation: 'Synthetic improvement coverage.' },
              ],
              opportunities,
              assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
                dimension => ({
                  imageId: 'desktop',
                  dimension,
                  status: bad && dimension === 'layout' ? 'finding' : 'pass',
                  observation: 'Synthetic visual response.',
                }),
              ),
              findings: bad
                ? [
                    {
                      imageId: 'desktop',
                      dimension: 'layout',
                      severity: 'high',
                      title: 'Secondary action overlaps primary',
                      expected: 'Separate actions',
                      actual: 'Synthetic overlap',
                      reproduction: ['Open declared desktop view'],
                    },
                  ]
                : [],
              summary: 'Synthetic inspection',
              limits: ['Not a real provider or browser judgment.'],
            }),
          };
        }
        const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
          arch = o.prompt.includes('architecture/security:');
        const findings =
          sourceFinding && !arch && paths.includes('app.mjs')
            ? [
                {
                  path: 'app.mjs',
                  line: 1,
                  title: 'Wrong answer',
                  severity: 'medium',
                  expected: '43',
                  actual: '42',
                  reproduction: ['Read app.mjs'],
                  evidence: ['app.mjs:1'],
                },
              ]
            : [];
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            findings,
            reviewedFiles: paths,
            reviewedObjectives: ['source', 'architecture', 'security'],
            summary: 'Synthetic source response',
          }),
        };
      },
    },
  };
}
/** Runs the task once to the step after the gates, then resumes the same checkpoint at every budget from the calls spent to ten more,
 * checking that the plan fits exactly when the loop dispatches its diagnosis or repair. */
async function parity(t, { project: options = {}, provider: replies = {}, inject = () => {} }, expect) {
  const s = await project(t, options);
  await runTask(s, provider(s, replies).deps);
  const base = await loadTask(s.root);
  base.retryAt = past();
  base.status = 'needs_review';
  inject(base);
  await saveTask(base);
  const snapshot = JSON.stringify(base),
    results = [];
  for (let max = base.calls; max <= base.calls + 10; max++) {
    const state = JSON.parse(snapshot);
    state.options.maxAgentCalls = max;
    state.options.requireScopeBudgetFit = true;
    await saveTask(state);
    const plan = (await statusReport(await loadTask(s.root))).budgetPlan,
      { seen, deps } = provider(s, replies),
      run = await runTask(await loadTask(s.root), deps);
    assert.equal(seen.reviews, 0, 'the resumed checkpoint has current source and visual reviews');
    results.push({ max, plan, run, dispatched: seen.repairSteps.length > 0, first: seen.repairSteps[0] });
  }
  const { plan } = results[0];
  assert.equal(
    plan.minimumRepairReserve,
    repairCallReserve({ scopes: plan.totalScopes, visualCalls: plan.visualCalls, diagnosis: expect.diagnosis }),
    JSON.stringify(plan),
  );
  assert.equal(plan.repairDiagnosis, expect.diagnosis);
  assert.equal(plan.repairDispatchable, expect.dispatchable);
  for (const r of results) {
    assert.equal(
      expect.dispatchable ? r.plan.fitsMinimumMandatory : false,
      r.dispatched,
      'plan and gates disagree at --max-calls ' + r.max + ': ' + r.run.stopReason,
    );
    if (!r.plan.fitsMinimumMandatory)
      assert.equal(r.run.stopDetail?.kind, 'budget_insufficient_for_scope', r.run.stopReason);
    else
      assert.doesNotMatch(r.run.stopReason ?? '', /budget reserved/, 'a plan that fits is never stopped at a reserve');
    if (r.dispatched) assert.equal(r.first, expect.diagnosis ? 'visual-diagnosis' : 'edit-proposal');
  }
  assert.ok(
    results.some(r => r.plan.fitsMinimumMandatory) && results.some(r => !r.plan.fitsMinimumMandatory),
    'both sides of the boundary are exercised',
  );
  return results;
}
test('(a) a failing required check alone does not replace the visual diagnosis the gate reserves for', async t => {
  await parity(t, { project: { failingCheck: true } }, { diagnosis: true, dispatchable: true });
});
test('(b) an authorized improvement experiment is diagnosed first even with a repairable source finding', async t => {
  await parity(
    t,
    { project: { style: fixed, improveUX: true }, provider: { sourceFinding: true, opportunities: [opportunity] } },
    { diagnosis: true, dispatchable: true },
  );
});
test('authorized improvements on a passed visual review reserve their diagnosis and repair', async t => {
  await parity(
    t,
    { project: { style: fixed, improveUX: true }, provider: { opportunities: [opportunity] } },
    { diagnosis: true, dispatchable: true },
  );
});
test('(c) open findings the repair batch excludes leave the visual diagnosis in the reserve', async t => {
  const stale = {
    id: 'visual:stale',
    origin: 'visual',
    status: 'open',
    path: 'style.css',
    line: 1,
    severity: 'medium',
    title: 'Stale visual finding',
    expected: 'e',
    actual: 'a',
    revision: 'an-older-revision',
  };
  await parity(t, { inject: s => s.findings.push(stale) }, { diagnosis: true, dispatchable: true });
  const gone = {
    id: 'gone-1',
    path: 'gone.mjs',
    line: 1,
    severity: 'medium',
    title: 'Finding on removed source',
    expected: 'e',
    actual: 'a',
    status: 'open',
  };
  await parity(t, { inject: s => s.findings.push(gone) }, { diagnosis: true, dispatchable: true });
});
test('a repairable source finding without visual findings reserves only the repair', async t => {
  await parity(
    t,
    { project: { style: fixed }, provider: { sourceFinding: true } },
    { diagnosis: false, dispatchable: true },
  );
});
test('a finding nothing can repair is not answered with a request for more calls', async t => {
  const gone = {
    id: 'gone-1',
    path: 'gone.mjs',
    line: 1,
    severity: 'medium',
    title: 'Finding on removed source',
    expected: 'e',
    actual: 'a',
    status: 'open',
  };
  const results = await parity(
    t,
    { project: { style: fixed }, inject: s => s.findings.push(gone) },
    { diagnosis: false, dispatchable: false },
  );
  for (const r of results) {
    if (r.plan.fitsMinimumMandatory) assert.match(r.run.stopReason, /no speculative repair was dispatched/);
    else {
      assert.match(r.run.stopReason, /more calls alone will not dispatch a repair/);
      assert.doesNotMatch(r.run.stopReason, /pass --max-calls/);
    }
  }
});
