import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  runTask,
  selectRepairBatch,
  expectedCallTokens,
  failingCheckNote,
  repairReviewReserve,
  repairPromptBatch,
  repairCallReserve,
  reviewBudgetPlan,
} from '../scripts/chalko/harness.mjs';
import { projectReadiness } from '../scripts/chalko/hooks.mjs';
import { failedCheckDetail } from '../scripts/chalko/check-output.mjs';
// The repairer gets the failing check and its failure details, and estimated tokens for diagnosis, repair and verification are
// reserved before diagnosis starts.
// Synthetic fixtures only.
const finding = (id, path, severity = 'medium', extra = {}) => ({
  id,
  path,
  line: 1,
  severity,
  title: id,
  expected: 'e',
  actual: 'a',
  status: 'open',
  ...extra,
});
test('a failing required check rides along with every source repair batch', () => {
  const check = finding('check:product-contracts', 'package.json', 'high', {
    detail: 'Failing parts: [{"id":"stock-feedback"}]',
  });
  const sources = [finding('a1', 'app.js'), finding('a2', 'app.js', 'low'), finding('s1', 'styles.css', 'high')];
  const batch = selectRepairBatch([check, ...sources]);
  assert.ok(
    batch.some(f => f.id === 'check:product-contracts'),
    'the failing check is in the batch',
  );
  assert.deepEqual(
    batch.filter(f => !f.id.startsWith('check:')).map(f => f.id),
    ['s1', 'a1', 'a2'],
    'source findings keep their order',
  );
  const many = Array.from({ length: 20 }, (_, i) => finding('f' + i, 'f' + i + '.js'));
  assert.ok(
    selectRepairBatch([check, ...many]).some(f => f.id === check.id),
    'even when the source batch is full',
  );
  assert.deepEqual(
    selectRepairBatch([check]).map(f => f.id),
    [check.id],
    'alone, as before',
  );
  assert.equal(
    selectRepairBatch([{ ...check, status: 'resolved' }, ...sources]).some(f => f.id === check.id),
    false,
    'a passing check is not sent',
  );
});
test('a failing check report names its failing parts; plain output keeps its last lines', () => {
  const nested = {
    checks: [
      { id: 'public-smoke', passed: true },
      {
        id: 'rendered-product',
        passed: false,
        exitCode: 1,
        output: JSON.stringify({
          checks: [
            { id: 'ordinary-cart', passed: true },
            {
              id: 'stock-feedback',
              criterion: 'Update visible available stock when the reservation state changes.',
              passed: false,
              actual: { before: 'Notebook · 5 in stock', after: 'Notebook · 4 in stock (1 held)' },
            },
          ],
        }),
      },
    ],
  };
  const detail = failedCheckDetail('product checks\n' + JSON.stringify(nested));
  assert.match(detail, /^Failing parts: /);
  assert.match(detail, /stock-feedback/);
  assert.match(detail, /5 in stock/);
  assert.match(detail, /4 in stock/);
  assert.doesNotMatch(detail, /ordinary-cart|public-smoke/, 'passing parts are left out');
  assert.doesNotMatch(detail, /rendered-product/, 'a wrapper is replaced by the parts that failed inside it');
  assert.equal(
    failedCheckDetail('a\nb\nAssertionError: expected 3, got 2\n'),
    'Output (3 lines): a | b | AssertionError: expected 3, got 2',
  );
  assert.equal(failedCheckDetail(''), null);
  assert.ok(failedCheckDetail('x'.repeat(5000)).length <= 1500, 'bounded');
});
test('the token budget refuses a call it is not expected to cover instead of overrunning the limit', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-repair-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['a', 'b', 'c', 'd']) {
    await mkdir(join(root, dir));
    for (let i = 0; i < 4; i++)
      await writeFile(join(root, dir, 'm' + i + '.mjs'), 'export const v' + i + '=' + i + ';\n'.repeat(40));
  }
  const s = await createTask(root, 'audit', {
    adapter: 'codex',
    reviewStrategy: 'independent',
    concurrency: 1,
    maxTokens: 100,
    maxAgentCalls: 20,
  });
  assert.ok(s.reviewJobs.length >= 3, 'enough review calls to cross the limit');
  let calls = 0;
  const invokeAgent = async o => {
    calls++;
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 20, outputTokens: 20 },
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Fixture',
      }),
    };
  };
  await runTask(s, { invokeAgent });
  const used = s.usage.totalBudgetTokens ?? s.usage.inputTokens + s.usage.outputTokens;
  assert.equal(calls, 2, 'the third 40-token call would end at 120 of 100');
  assert.ok(used <= 100, 'used ' + used);
  assert.match(s.stopReason, /Token budget reserved: the next call is expected to need about 40 tokens and 20 remain/);
});
test('a repair prompt with a failing required check says to fix it first and to meet its criterion as written', () => {
  const note = failingCheckNote([finding('a1', 'app.js'), finding('check:product-contracts', 'package.json', 'high')]);
  assert.match(note, /^\nThe first items are failing required checks\. Fix them first/);
  assert.match(note, /as written, including the visible wording/);
  assert.equal(failingCheckNote([finding('a1', 'app.js')]), '', 'no note without a failing check');
  assert.equal(failingCheckNote([{ ...finding('check:x', 'package.json'), status: 'resolved' }]), '');
});
test('the diagnosis is not started when the diagnosis, the repair and its verification do not fit together', () => {
  // The remaining budget covers the diagnosis alone; the full diagnosis, repair and verification sequence exceeds it.
  const state = {
    options: { maxTokens: 270000, maxAgentCalls: 20, repairStrategy: 'auto' },
    calls: 7,
    reviewJobs: [{ kind: 'comprehensive' }],
    manifest: { visualReview: {} },
    usage: { totalBudgetTokens: 164900, unknownCalls: 0 },
    callCostMax: { comprehensive: 20453, visual: 17984, 'visual-diagnosis': 27096, 'native-repair': 64426 },
  };
  assert.equal(repairReviewReserve(state), null, 'without the diagnosis the repair and its review fit');
  assert.match(
    repairReviewReserve(state, undefined, 27096),
    /the diagnosis \(about 27096 tokens\), a repair \(about 64426 tokens\) and the review that verifies it \(about 38437\) need about 129959; 105100 remain/,
  );
  // Sixteen views take four visual calls; the reserve must count all four, not one.
  const sixteen = {
    ...state,
    manifest: { visualReview: { views: Array.from({ length: 16 }, (_, i) => 'v' + i) } },
    calls: 12,
  };
  assert.doesNotMatch(
    repairReviewReserve(sixteen) ?? '',
    /Agent call budget/,
    'eight calls left cover repair, source review and four visual groups',
  );
  assert.match(
    repairReviewReserve({ ...sixteen, calls: 15 }) ?? '',
    /plus 4 visual review call\(s\) needs 6 remaining; available 5/,
  );
  assert.match(repairReviewReserve(sixteen) ?? '', /the review that verifies it \(about 92389\)/, '20453 + 4 × 17984');
  const fresh = { ...state, callCostMax: { comprehensive: 20453, visual: 17984, 'repair-plan': 20000 } };
  assert.match(
    repairReviewReserve({ ...fresh, usage: { totalBudgetTokens: 230000, unknownCalls: 0 } }) ?? '',
    /a repair \(about 20000 tokens\)/,
    'without an earlier editing session the proposal planner is the next step',
  );
});
test('the budget plan derives the repair reserve from the same function as the repair and visual diagnosis gates', () => {
  const jobs = [
      { id: 'source-0', kind: 'source', files: ['a.js'] },
      { id: 'architecture-security', kind: 'architecture', files: ['a.js'] },
    ],
    manifest = { files: ['a.js'], visualReview: { views: Array.from({ length: 5 }, (_, i) => 'v' + i) } };
  assert.equal(repairCallReserve({ scopes: 2, visualCalls: 2 }), 5);
  assert.equal(repairCallReserve({ scopes: 2, visualCalls: 2, diagnosis: true }), 6);
  // A pending source repair: 1 repair + 2 final review scopes + 2 visual groups (five views in groups of four).
  const source = reviewBudgetPlan(manifest, {
    mode: 'fix',
    jobs,
    visualReviewed: true,
    hasPendingRepair: true,
    maxAgentCalls: 6,
  });
  assert.equal(source.minimumRepairReserve, 5);
  assert.equal(source.minimumMandatoryCalls, 2 + 5);
  assert.equal(source.fitsMinimumMandatory, false);
  assert.equal(source.repairDiagnosis, false);
  // Visual findings with no source repair pending start with a read-only diagnosis, which the diagnosis gate also reserves.
  const visual = reviewBudgetPlan(manifest, {
    mode: 'fix',
    jobs,
    visualReviewed: true,
    visualRepairPending: true,
    maxAgentCalls: 10,
  });
  assert.equal(visual.minimumRepairReserve, 6);
  assert.equal(visual.repairDiagnosis, true);
  assert.equal(
    visual.repairReserveFormula,
    '1 repair + 1 visual diagnosis + 2 final review scope(s) + 2 final visual review call(s)',
  );
  assert.equal(
    reviewBudgetPlan(manifest, {
      mode: 'audit',
      jobs,
      visualReviewed: true,
      hasPendingRepair: true,
      visualRepairPending: true,
    }).minimumRepairReserve,
    0,
    'audit mode never repairs',
  );
  // The repair gate itself, on a state with the same scopes and views.
  const state = {
    mode: 'fix',
    options: { maxAgentCalls: 12, maxTokens: null, repairStrategy: 'auto' },
    calls: 5,
    reviewJobs: jobs,
    manifest,
  };
  assert.equal(repairReviewReserve(state), null, 'seven calls left cover the reserve of five');
  assert.match(repairReviewReserve({ ...state, calls: 8 }) ?? '', /needs 5 remaining; available 4/);
});
test('the token reserve reason states the reserve formula the pre-run plan cannot estimate', () => {
  const state = {
    options: { maxTokens: 100000, maxAgentCalls: 20, repairStrategy: 'auto' },
    calls: 3,
    reviewJobs: [{ kind: 'source' }, { kind: 'architecture' }],
    manifest: { visualReview: { views: ['v'] } },
    usage: { totalBudgetTokens: 60000, unknownCalls: 0 },
    callCostMax: { source: 10000, architecture: 10000, visual: 5000, 'repair-plan': 20000 },
  };
  assert.match(
    repairReviewReserve(state) ?? '',
    /need about 45000; 40000 remain \(reserve = repair \+ one final review of all 2 scope\(s\) \+ 1 visual review call\(s\), each at its expected per-call tokens\)/,
  );
});
test('a fix-mode preflight warns when a clean audit fits but one repair round does not', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-repair-round-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['a', 'b', 'c', 'd']) {
    await mkdir(join(root, dir));
    for (let i = 0; i < 4; i++)
      await writeFile(join(root, dir, 'm' + i + '.mjs'), 'export const v' + i + '=' + i + ';\n'.repeat(40));
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  const tight = await projectReadiness(root, {
    options: { trustChecks: true, maxAgentCalls: 6, mode: 'fix', adapter: 'claude' },
  });
  assert.equal(tight.review.fitsMinimumMandatory, true);
  assert.equal(tight.review.fitsRepairRound, false);
  assert.equal(tight.review.repairRoundReserve, 1 + tight.review.scopes);
  assert.ok(
    tight.warnings.some(w =>
      /one fix repair round needs \d+ call\(s\).*any finding will stop at the repair reserve/.test(w),
    ),
    tight.warnings.join('\n'),
  );
  const audit = await projectReadiness(root, {
    options: { trustChecks: true, maxAgentCalls: 6, mode: 'audit', adapter: 'claude' },
  });
  assert.equal(audit.review.fitsRepairRound, null, 'audit mode has no repair round');
  assert.ok(!audit.warnings.some(w => /repair round/.test(w)));
});
test('a repair prompt keeps what the repairer acts on and drops ledger fields', () => {
  const visual = {
    id: 'visual:5d1e1171cfe782b3cd5645ef',
    origin: 'visual',
    visualFindingId: 'vf-1',
    visualScopeHash: 'a'.repeat(64),
    visualPolicyHash: 'b'.repeat(64),
    viewId: 'desktop',
    dimension: 'layout',
    title: 'Add and Clear overlap',
    severity: 'high',
    path: 'styles.css',
    line: 1,
    sourceHash: 'c'.repeat(64),
    sourceAnchor: '.actions button+button{margin-left:-34px}',
    sourceLocation: { method: 'exact-line' },
    diagnosisLog: '.chalko/logs/x.json',
    diagnosisLogHash: 'd'.repeat(64),
    visualLog: '.chalko/logs/y.json',
    visualLogHash: 'e'.repeat(64),
    expected: 'Separate targets',
    actual: 'x'.repeat(900),
    reproduction: ['a', 'b', 'c', 'd', 'e', 'f'],
    evidence: ['1', '2', '3', '4'],
    status: 'pending_verification',
    jobId: 'visual-diagnosis',
    revision: 'f'.repeat(64),
  };
  const uiux = {
    id: 'uiux:1',
    origin: 'uiux',
    opportunityId: 'uiux:abc',
    area: 'feedback',
    title: 'Confirm adds',
    severity: 'low',
    path: 'app.js',
    line: 3,
    improvementCheckId: 'ux-1',
    improvementVerification: { method: 'interaction-test', criterion: 'c' },
    expected: 'Optional UI/UX proposal: show a confirmation',
    actual: 'none',
    reproduction: ['r'],
    evidence: ['e'],
    status: 'open',
  };
  const check = finding('check:product-contracts', 'package.json', 'high', {
    detail: 'Failing parts: [...]',
    evidence: ['.chalko/logs/z.json'],
    revision: 'r',
  });
  const [c, v, u] = repairPromptBatch([visual, check, uiux]);
  assert.equal(c.id, 'check:product-contracts', 'failing checks first');
  assert.equal(c.evidence, undefined);
  assert.equal(c.detail, 'Failing parts: [...]');
  for (const k of [
    'diagnosisLog',
    'visualLogHash',
    'sourceHash',
    'revision',
    'status',
    'jobId',
    'sourceLocation',
    'visualScopeHash',
  ])
    assert.equal(v[k], undefined, k);
  assert.equal(v.id, visual.id);
  assert.equal(v.sourceAnchor, visual.sourceAnchor);
  assert.equal(v.viewId, 'desktop');
  assert.ok(v.actual.length <= 500);
  assert.equal(v.reproduction.length, 4);
  assert.equal(v.evidence.length, 3);
  assert.deepEqual([u.opportunityId, u.area, u.improvementCheckId], ['uiux:abc', 'feedback', 'ux-1']);
  assert.deepEqual(u.improvementVerification, uiux.improvementVerification);
});
test('an editing session is expected to cost more than the read-only calls seen so far', () => {
  const state = { callCostMax: { source: 30000, visual: 40000 } };
  assert.equal(expectedCallTokens(state, { kind: 'source' }, true), 30000);
  assert.equal(
    expectedCallTokens(state, { kind: 'repair-plan' }, true),
    40000,
    'an unseen read-only kind borrows the largest',
  );
  assert.equal(
    expectedCallTokens(state, { kind: 'repair' }, false),
    120000,
    'an unseen native repair: three times the largest',
  );
  assert.equal(
    expectedCallTokens({ callCostMax: { ...state.callCostMax, 'native-repair': 90000 } }, { kind: 'repair' }, false),
    90000,
  );
  assert.equal(expectedCallTokens({}, { kind: 'source' }, true), 0, 'nothing seen: no guess');
});
// A repairer that also writes journeys for render-checked improvements can hit the eight-journey limit and stop validation at the
// ninth file. The prompt names the exact required journeys, the room left, and forbids any other journey file.
test('a repair prompt names the required journey files, the room left and forbids others', async () => {
  const { journeyBudgetText } = await import('../scripts/chalko/harness.mjs');
  const state = { manifest: { files: ['app.js', 'checks/added/ux-a.journey.json', 'checks/added/ux-b.journey.json'] } };
  const work = [{ improvementCheckId: 'ux-c' }, { improvementCheckId: 'ux-a' }];
  const text = journeyBudgetText(state, work);
  assert.match(text, /Journey files: 2 of at most 8 exist; more stop validation\./);
  assert.match(
    text,
    /Required journey files: \["checks\/added\/ux-c\.journey\.json"\]\. Add every one of them and no other journey file\./,
    'an existing journey is not required again',
  );
  assert.match(journeyBudgetText(state, []), /No journey file is required in this repair; add none\./);
});
