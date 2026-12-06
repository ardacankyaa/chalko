import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, statusReport } from '../scripts/chalko/harness.mjs';
import { uiuxApplyPolicy, triageOpportunities, evaluateCriterion } from '../scripts/chalko/visual-apply.mjs';
import { visualPolicy } from '../scripts/chalko/visual-phase.mjs';
import { parseVisualOpportunities } from '../scripts/chalko/visual-opportunities.mjs';
import { main } from '../scripts/chalko.mjs';
// Every provider response and capture below is explicitly synthetic: no browser, model or account call, and never human or native evidence.
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = s => createHash('sha256').update(s).digest('hex');
const css = w => '.cancel:focus-visible { outline-width: ' + w + 'px; }\n',
  METRIC = 'cancel-focus-outline-px';
const opportunity = (title, priority, value, extra = {}) => ({
  imageId: 'desktop',
  area: 'accessibility',
  priority,
  title,
  observation: 'Synthetic fixture observation of the Cancel control.',
  userImpact: 'Hypothesized only; not measured.',
  proposal: 'Synthetic proposal: ' + title,
  verification: {
    method: 'render-check',
    criterion: 'Cancel focus outline is at least ' + value + 'px',
    check: { metric: METRIC, op: '>=', value },
  },
  tradeoff: 'Synthetic tradeoff.',
  ...extra,
});
const standard = [
  opportunity('Visible keyboard focus on Cancel', 'high', 2),
  opportunity('Thicker decorative outline', 'low', 9),
  opportunity('Rounder buttons', 'high', 9, { taste: true }),
];
async function fixture(t, { apply, mode = 'fix', width = 0, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-apply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'style.css'), css(width));
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['desktop'],
        criteria: 'Cancel and Save must stay distinct and readable.',
        ...(apply === undefined ? {} : { applyOpportunities: apply }),
      },
    }),
  );
  return createTask(root, mode, { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 20, ...options });
}
function boundaries(s, { repairWidth = 2, regressAt, opportunities = standard, unmapped = false } = {}) {
  const counts = { source: 0, visual: 0, diagnosis: 0, proposal: 0, check: 0 },
    prompts = [];
  const width = async () => Number(/outline-width: (\d+)px/.exec(await readFile(join(s.root, 'style.css'), 'utf8'))[1]);
  const deps = {
    executeCheck: async ({ command }) => {
      counts.check++;
      const startedAt = new Date().toISOString();
      await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
      await writeFile(join(s.root, '.chalko/captures/desktop.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: [
          {
            id: 'desktop',
            path: '.chalko/captures/desktop.png',
            sha256: sha(png),
            metrics: { [METRIC]: await width() },
          },
        ],
      });
      await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'Synthetic fixture capture with a synthetic producer metric.' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      const usage = { inputTokens: 10, outputTokens: 5 };
      if (o.purpose === 'visual-review') {
        counts.visual++;
        prompts.push(o.prompt);
        const regressed = regressAt !== undefined && (await width()) === regressAt;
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
                status: regressed && dimension === 'layout' ? 'finding' : 'pass',
                observation: 'Synthetic visual response for pipeline testing.',
              }),
            ),
            findings: regressed
              ? [
                  {
                    imageId: 'desktop',
                    dimension: 'layout',
                    severity: 'high',
                    title: 'Outline overlaps Save',
                    expected: 'Separate targets',
                    actual: 'Synthetic overlap',
                    reproduction: ['Open declared desktop view'],
                  },
                ]
              : [],
            summary: 'Synthetic inspection result',
            limits: ['Not a real provider or browser judgment.'],
          }),
        };
      }
      if (o.purpose === 'visual-diagnosis') {
        counts.diagnosis++;
        assert.equal(o.readOnly, true);
        assert.equal(o.imageInputs, undefined);
        const issues = JSON.parse(o.prompt.split('UI/UX opportunities: ')[1].split('\n')[0]),
          code = await readFile(join(s.root, 'style.css'), 'utf8');
        assert.ok(issues.every(i => i.priority !== 'low'));
        if (unmapped)
          return {
            status: 'completed',
            usage,
            text: JSON.stringify({
              diagnoses: [],
              unmapped: issues.map(i => ({
                visualFindingId: i.id,
                reason: 'Synthetic: no permitted source location established.',
              })),
              reviewedFiles: ['style.css'],
              reviewedCriteria: [],
              summary: 'Synthetic unmapped result',
            }),
          };
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            diagnoses: issues.map(i => ({
              visualFindingId: i.id,
              path: 'style.css',
              line: 1,
              sourceHash: sha(code),
              anchor: code.trim(),
              reason: 'The focus-visible rule sets the outline width.',
              reproduction: ['Inspect style.css line 1'],
              evidence: ['style.css:1 declares the outline width'],
            })),
            unmapped: [],
            reviewedFiles: ['style.css'],
            reviewedCriteria: [],
            summary: 'Synthetic source mapping',
          }),
        };
      }
      if (o.purpose === 'edit-proposal') {
        counts.proposal++;
        const code = await readFile(join(s.root, 'style.css'), 'utf8');
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            edits: [{ path: 'style.css', expectedHash: sha(code), content: css(repairWidth) }],
            summary: 'Synthetic opt-in UI/UX application',
          }),
        };
      }
      counts.source++;
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage,
        text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Synthetic clean source response' }),
      };
    },
  };
  return { deps, counts, prompts };
}
const statuses = s => (s.uiuxApplications ?? []).map(r => r.status);
test('default opt-out keeps opportunities as recorded proposals without diagnosis or repair', async t => {
  const s = await fixture(t),
    { deps, counts, prompts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), css(0));
  assert.equal(s.uiuxApplications, undefined);
  assert.equal(s.manifest.uiuxApply, null);
  assert.ok(!prompts[0].includes('verification.check'));
  const report = await statusReport(s);
  assert.equal(report.uiuxApplication.policy.mode, 'off');
  assert.deepEqual(report.uiuxApplication.records, []);
  assert.ok(report.uiuxApplication.current.every(o => o.status === 'proposed'));
  assert.equal(report.visualReview.opportunities.length, 3);
});
test('an already satisfied machine-checkable criterion is rejected with zero repair calls', async t => {
  const s = await fixture(t, { apply: 'auto', width: 3 }),
    { deps, counts, prompts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(s.calls, counts.source + counts.visual);
  assert.ok(prompts[0].includes('verification.check') && prompts[0].includes(METRIC));
  assert.deepEqual(statuses(s), ['rejected_already_satisfied']);
  assert.equal(s.uiuxApplications[0].before.value, 3);
  const report = await statusReport(s),
    current = Object.fromEntries(report.uiuxApplication.current.map(o => [o.priority + (o.taste ? '-taste' : ''), o]));
  assert.equal(current.high.status, 'rejected_already_satisfied');
  assert.equal(current.low.status, 'proposed');
  assert.equal(current['high-taste'].status, 'proposed');
  assert.match(current['high-taste'].reason, /taste/);
  const lines = [],
    log = console.log;
  console.log = v => lines.push(String(v));
  try {
    assert.equal(await main(['status', s.root]), 0);
  } finally {
    console.log = log;
  }
  assert.ok(
    lines.some(l => l.includes('auto-apply: 0 criterion-verified, 1 already satisfied, 0 unverified, 0 regressed')),
  );
});
test('a failing criterion is mapped read-only, applied through the protected repair path and verified by fresh capture and review', async t => {
  const s = await fixture(t, { apply: 'auto' }),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), css(2));
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 1);
  assert.equal(counts.visual, 2);
  assert.equal(counts.check, 2);
  const applied = s.uiuxApplications.find(r => r.status === 'applied_verified');
  assert.ok(applied);
  assert.equal(applied.before.value, 0);
  assert.equal(applied.after.value, 2);
  assert.equal(applied.after.criterion, 'pass');
  assert.notEqual(applied.after.visualScopeHash, applied.visualScopeHash);
  assert.deepEqual(applied.regressions, []);
  // The re-proposed opportunity on the fresh capture is filtered as already satisfied instead of spending another repair.
  assert.deepEqual(statuses(s), ['applied_verified', 'rejected_already_satisfied']);
  assert.equal(s.repairs.length, 1);
  assert.equal(s.repairs[0].kind, 'uiux-opportunity');
  assert.equal(s.findings.length, 0);
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.metrics.verifiedResolvedFindings, 0);
  assert.equal(report.uiuxApplication.counts.applied_verified, 1);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
});
test('a failed fresh verification is kept, not reverted, and holds the gate at Needs review', async t => {
  const s = await fixture(t, { apply: 'auto' }),
    { deps, counts } = boundaries(s, { repairWidth: 1 });
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), css(1));
  assert.equal(counts.proposal, 1);
  assert.deepEqual(statuses(s), ['applied_unverified']);
  assert.match(s.uiuxApplications[0].reason, /still fails/);
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(report.gate.reasons.some(r => r.includes('applied_unverified')));
  assert.deepEqual(report.uiuxApplication.open, [s.uiuxApplications[0].opportunityId]);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
  assert.equal(s.status, 'needs_review');
});
test('a regressed previously clean dimension stops automatic repair without reverting', async t => {
  const s = await fixture(t, { apply: 'auto' }),
    { deps, counts } = boundaries(s, { regressAt: 2 });
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 1);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), css(2));
  assert.deepEqual(statuses(s), ['regressed']);
  assert.deepEqual(s.uiuxApplications[0].regressions, ['visual desktop|layout']);
  assert.match(s.stopReason, /no automatic revert/);
  assert.ok((await statusReport(s)).gate.reasons.some(r => r.includes('regressed')));
});
test('an unmapped opportunity spends no repair and is not remapped on resume', async t => {
  const s = await fixture(t, { apply: 'auto' }),
    { deps, counts } = boundaries(s, { unmapped: true });
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 0);
  assert.deepEqual(statuses(s), ['unmapped']);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
});
test('opportunity application respects the reserved final-review call budget', async t => {
  const s = await fixture(t, { apply: 'auto', maxAgentCalls: 7 }),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(s.status, 'verified');
  assert.match(s.stopReason, /^UI\/UX opportunities not applied: Agent call budget reserved/);
  assert.deepEqual(statuses(s), []);
  assert.match(
    (await statusReport(s)).uiuxApplication.current.find(o => o.priority === 'high' && !o.taste).reason,
    /Eligible/,
  );
});
test('an interrupted opportunity mutation keeps reconcile semantics and is never reported as verified', async t => {
  const s = await fixture(t, { apply: 'auto' }),
    { deps } = boundaries(s);
  await runTask(s, {
    ...deps,
    applyEdits: async (scope, plan, { beforeWrite }) => {
      await beforeWrite();
      throw Error('Synthetic interruption after mutation intent');
    },
  });
  assert.equal(s.status, 'blocked');
  assert.equal(s.pendingMutation, true);
  assert.deepEqual(statuses(s), ['mapped']);
  assert.equal(s.repairs.at(-1).status, 'interrupted');
  const resumed = await loadTask(s.root),
    later = boundaries(resumed);
  await runTask(resumed, later.deps);
  assert.equal(resumed.status, 'blocked');
  assert.equal(later.counts.proposal, 0);
  resumed.pendingMutation = false;
  await runTask(resumed, later.deps);
  assert.deepEqual(statuses(resumed), ['applied_unverified']);
  assert.equal(later.counts.proposal, 0);
  assert.equal(resumed.status, 'needs_review');
  assert.ok((await statusReport(resumed)).gate.reasons.some(r => r.includes('applied_unverified')));
});
test('audit mode never applies opportunities even when the policy is enabled', async t => {
  const s = await fixture(t, { apply: 'auto', mode: 'audit' }),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(s.uiuxApplications, undefined);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), css(0));
  assert.match(
    (await statusReport(s)).uiuxApplication.current.find(o => o.priority === 'high' && !o.taste).reason,
    /fix mode/,
  );
});
test('an old checkpoint without application fields reloads unchanged, and legacy opportunities stay unapplied after opting in', async t => {
  const legacy = standard.map(({ taste, verification: { check, ...verification }, ...o }) => ({ ...o, verification }));
  const s = await fixture(t),
    { deps } = boundaries(s, { opportunities: legacy });
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.ok(
    s.visualReviews
      .at(-1)
      .visualReview.opportunities.every(o => !Object.hasOwn(o.verification, 'check') && !Object.hasOwn(o, 'taste')),
  );
  const file = join(s.root, '.chalko/task.json'),
    saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.uiuxApplications;
  delete saved.manifest.uiuxApply;
  await writeFile(file, JSON.stringify(saved, null, 2));
  const old = await loadTask(s.root),
    report = await statusReport(old);
  assert.equal(report.gate.status, 'Verified');
  assert.deepEqual(report.uiuxApplication.records, []);
  const later = boundaries(old, { opportunities: legacy });
  await runTask(old, later.deps);
  assert.equal(old.calls, s.calls);
  assert.equal(old.status, 'verified');
  const config = JSON.parse(await readFile(join(s.root, 'chalko.config.json'), 'utf8'));
  config.visualReview.applyOpportunities = { mode: 'auto' };
  await writeFile(join(s.root, 'chalko.config.json'), JSON.stringify(config));
  const resumed = await loadTask(s.root),
    again = boundaries(resumed, { opportunities: legacy });
  await runTask(resumed, again.deps);
  assert.equal(again.counts.diagnosis, 0);
  assert.equal(again.counts.proposal, 0);
  assert.equal(resumed.status, 'verified');
  assert.deepEqual(statuses(resumed), ['not_machine_checkable', 'not_machine_checkable']);
});
test('policy, criterion parsing and per-round triage bounds stay explicit', () => {
  assert.equal(uiuxApplyPolicy(undefined), null);
  assert.equal(uiuxApplyPolicy('off'), null);
  assert.deepEqual(uiuxApplyPolicy('auto'), { mode: 'auto', priorities: ['high', 'medium'], maxPerRound: 1 });
  for (const bad of [
    { mode: 'auto', priorities: ['low'] },
    { mode: 'auto', maxPerRound: 4 },
    { mode: 'always' },
    { mode: 'auto', extra: true },
    'on',
  ])
    assert.throws(() => uiuxApplyPolicy(bad));
  const policy = { packet: '.chalko/captures/review.json', views: ['desktop'], criteria: 'Synthetic criteria.' };
  assert.deepEqual(visualPolicy({ ...policy, applyOpportunities: 'auto' }), visualPolicy(policy));
  assert.throws(() => visualPolicy({ ...policy, applyOpportunities: { mode: 'auto', priorities: ['low'] } }));
  const receipts = [{ id: 'desktop', sha256: 'a'.repeat(64) }],
    data = o => ({
      improvementReviews: [{ imageId: 'desktop', status: 'reviewed', observation: 'Synthetic.' }],
      opportunities: [o],
    });
  for (const check of [
    { metric: 'x', op: '~', value: 1 },
    { metric: 'x', op: '>=', value: true },
    { metric: 'bad metric', op: '>=', value: 1 },
    { metric: 'x', op: '>=', value: 1, extra: 1 },
  ])
    assert.throws(() =>
      parseVisualOpportunities(
        data(opportunity('Bad check', 'high', 2, { verification: { method: 'render-check', criterion: 'c', check } })),
        receipts,
      ),
    );
  assert.throws(() => parseVisualOpportunities(data(opportunity('Bad taste', 'high', 2, { taste: 'yes' })), receipts));
  assert.deepEqual(evaluateCriterion({ metric: 'm', op: '==', value: true }, { m: true }), {
    status: 'pass',
    value: true,
  });
  assert.equal(evaluateCriterion({ metric: 'm', op: '>=', value: 2 }, { m: '2' }).status, 'unavailable');
  const parsed = parseVisualOpportunities(data(opportunity('First', 'medium', 5)), receipts).opportunities.concat(
    parseVisualOpportunities(data(opportunity('Second', 'high', 5)), receipts).opportunities,
  );
  const state = { revision: 'r1', findings: [] },
    visual = {
      status: 'passed',
      record: { scopeHash: 's1', log: 'l', logHash: 'h' },
      review: { assessments: [{ imageId: 'desktop', dimension: 'layout', status: 'pass' }], opportunities: parsed },
      capture: { metrics: { desktop: { [METRIC]: 0 } } },
    };
  const selected = triageOpportunities(state, visual, uiuxApplyPolicy('auto'), ['runtime-ui']);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].opportunity.title, 'Second');
  assert.equal(state.uiuxApplications.length, 0);
  assert.equal(triageOpportunities(state, visual, uiuxApplyPolicy({ mode: 'auto', maxPerRound: 2 }), []).length, 2);
});
