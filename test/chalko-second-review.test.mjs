import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  runTask,
  statusReport,
  saveTask,
  quotaRole,
  roleOptions,
  buildReviewJobs,
  reviewBudgetPlan,
  prioritizePendingScopes,
  stageKey,
  expectedCallTokens,
} from '../scripts/chalko/harness.mjs';
import {
  resolveExecutionOptions,
  callOptionsFor,
  secondReviewerOptions,
  reviewerOptions,
} from '../scripts/chalko/execution-options.mjs';
import { isHighRiskReviewJob, withSecondOpinions } from '../scripts/chalko/review-planner.mjs';
import { sourceFindingsForReview, applyReviewVerdicts } from '../scripts/chalko/review-resolution.mjs';
import { savedFlags } from '../scripts/chalko/handoff.mjs';
import { parseArguments } from '../scripts/chalko.mjs';

// One independent review per scope can miss real bugs (a reviewer from another provider can find a security gap the first misses). An opt-in second review gives every high-risk scope a twin job reviewed by a second reviewer, by default the other
// provider than the reviewer. All tests use synthetic fixtures and fake providers (zero live model calls).

test('--second-review is off by default and resolves to the other provider than the reviewer', () => {
  assert.equal(resolveExecutionOptions({ adapter: 'claude' }).secondReviewAdapter, undefined, 'off by default');
  const parsed = parseArguments(['audit', '.', '--agent', 'claude', '--second-review']);
  assert.equal(parsed.options.secondReview, true);
  const own = resolveExecutionOptions(parsed.options);
  assert.equal(own.secondReviewAdapter, 'codex', 'reviewer = agent claude, so the second reviewer is codex');
  assert.deepEqual(own.secondReviewModels, {});
  assert.equal(own.secondReview, undefined, 'only the resolved adapter is saved');
  assert.equal(resolveExecutionOptions({ adapter: 'codex', secondReview: true }).secondReviewAdapter, 'claude');
  assert.equal(
    resolveExecutionOptions({ adapter: 'claude', reviewAdapter: 'codex', secondReview: true }).secondReviewAdapter,
    'claude',
    'the other provider than --review-agent',
  );
  // Resolution is stable: a saved, resolved task resolves to the same reviewer again on resume.
  assert.equal(resolveExecutionOptions(own).secondReviewAdapter, 'codex');
});

test('--second-review-agent, --second-review-model and --second-review-effort are validated audit/fix start options', () => {
  const parsed = parseArguments([
    'fix',
    '.',
    '--agent',
    'claude',
    '--second-review-agent',
    'claude',
    '--second-review-model',
    'opus-test',
    '--second-review-effort',
    'high',
  ]);
  assert.equal(parsed.options.secondReviewAdapter, 'claude', 'an explicit adapter implies the second review');
  assert.deepEqual(parsed.options.secondReviewModels, { standard: { model: 'opus-test', effort: 'high' } });
  const resolved = resolveExecutionOptions(parsed.options);
  assert.equal(resolved.secondReviewAdapter, 'claude');
  assert.deepEqual(resolved.secondReviewModels, { standard: { model: 'opus-test', effort: 'high' } });
  for (const args of [
    ['status', '.', '--second-review'],
    ['resume', '.', '--second-review-agent', 'codex'],
    ['resume', '.', '--second-review-model', 'x'],
  ])
    assert.throws(() => parseArguments(args), /second-review/, args.join(' '));
  assert.throws(() => parseArguments(['audit', '.', '--second-review-effort', 'extreme']), /effort/i);
  assert.throws(
    () => parseArguments(['audit', '.', '--second-review-agent', 'codex', '--second-review-agent', 'claude']),
    /one --second-review-agent/,
  );
  assert.throws(() => parseArguments(['audit', '.', '--second-review-agent']), /Missing/);
  assert.throws(
    () => resolveExecutionOptions({ adapter: 'claude', secondReviewModels: { standard: { model: 'x' } } }),
    /second-review-agent|--second-review/,
    'a second reviewer model without a second review is a mistake',
  );
  for (const secondReviewAdapter of ['api', 'opencode', 'antigravity', 'unknown'])
    assert.throws(
      () => resolveExecutionOptions({ adapter: 'claude', secondReviewAdapter }),
      /second review/i,
      secondReviewAdapter,
    );
  for (const adapter of ['api', 'opencode', 'antigravity'])
    assert.throws(
      () =>
        resolveExecutionOptions(
          { adapter, secondReview: true, models: { standard: { model: 'x' } } },
          { requireModel: false },
        ),
      /second review/i,
      adapter,
    );
  assert.throws(
    () =>
      resolveExecutionOptions({
        adapter: 'claude',
        secondReviewAdapter: 'codex',
        secondReviewModels: { standard: { effort: 'extreme' } },
      }),
    /second reviewer model profile/i,
  );
  // No third quota role: with a separate reviewer the second reviewer must share the agent's or the reviewer's provider.
  assert.throws(
    () => resolveExecutionOptions({ adapter: 'codex', reviewAdapter: 'codex', secondReview: true }),
    /third quota role/,
    'default claude would be neither the agent (codex) nor the reviewer (codex)',
  );
  assert.equal(
    resolveExecutionOptions({
      adapter: 'codex',
      reviewAdapter: 'codex',
      secondReviewAdapter: 'codex',
      secondReviewModels: { standard: { model: 'other' } },
    }).secondReviewAdapter,
    'codex',
  );
  assert.equal(
    resolveExecutionOptions({
      adapter: 'claude',
      reviewAdapter: 'codex',
      secondReviewAdapter: 'codex',
      secondReviewModels: { standard: { model: 'other' } },
    }).secondReviewAdapter,
    'codex',
    "the reviewer's provider is allowed with another model (the same provider and default model is rejected; see the follow-up test)",
  );
});

test('handoff flags repeat the second reviewer', () => {
  const flags = savedFlags({
    options: {
      adapter: 'claude',
      secondReviewAdapter: 'codex',
      secondReviewModels: { standard: { model: 'gpt-x', effort: 'high' } },
    },
  }).join(' ');
  assert.match(flags, /--second-review-agent codex/);
  assert.match(flags, /--second-review-model "?gpt-x"?/);
  assert.match(flags, /--second-review-effort high/);
  assert.doesNotMatch(savedFlags({ options: { adapter: 'claude' } }).join(' '), /second-review/);
});

test('high-risk scopes are security-flagged review jobs and the architecture-security pass', () => {
  for (const flag of ['authReview', 'backendReview', 'agentSecurityReview', 'frontendSecurityReview'])
    assert.equal(isHighRiskReviewJob({ id: 's', kind: 'source', files: ['a'], [flag]: true }), true, flag);
  assert.equal(isHighRiskReviewJob({ id: 'architecture-security', kind: 'architecture', files: ['a'] }), true);
  assert.equal(isHighRiskReviewJob({ id: 's', kind: 'source', files: ['a'], backendReview: false }), false);
  assert.equal(
    isHighRiskReviewJob({ id: 's~second', kind: 'architecture', files: ['a'], secondOpinion: true }),
    false,
    'a twin never gets its own twin',
  );
});

test('withSecondOpinions adds a twin with its own cache identity after each high-risk job', () => {
  const jobs = [
    { id: 'source-0', kind: 'source', files: ['a.mjs'], scopeHash: 'h0', backendReview: false },
    {
      id: 'source-api',
      kind: 'source',
      files: ['server/api.mjs'],
      scopeHash: 'h1',
      backendReview: true,
      legacyScopeHashes: ['old1'],
    },
    {
      id: 'architecture-security',
      kind: 'architecture',
      files: ['a.mjs'],
      scopeHash: 'h2',
      backendReview: false,
      legacyScopeHashes: ['old2'],
      deltaContext: 'd',
      legacyDeltaContexts: ['ld'],
      contractItems: [{ id: 'c1' }],
      contractHash: 'ch',
    },
  ];
  assert.equal(withSecondOpinions(jobs, null), jobs, 'disabled: the plan is unchanged');
  const planned = withSecondOpinions(jobs, { adapter: 'codex', models: {} });
  assert.deepEqual(
    planned.map(j => j.id),
    ['source-0', 'source-api', 'source-api~second', 'architecture-security', 'architecture-security~second'],
  );
  for (const twin of planned.filter(j => j.secondOpinion)) {
    const primary = planned.find(j => j.id + '~second' === twin.id);
    assert.equal(twin.kind, primary.kind);
    assert.deepEqual(twin.files, primary.files);
    assert.equal(twin.backendReview, primary.backendReview);
    assert.notEqual(twin.scopeHash, primary.scopeHash, 'a cached primary review can never satisfy the twin');
    for (const field of ['legacyScopeHashes', 'deltaContext', 'legacyDeltaContexts', 'contractItems', 'contractHash'])
      assert.equal(twin[field], undefined, field + ' is not reused by a twin');
  }
  const again = withSecondOpinions(jobs, { adapter: 'codex', models: {} }),
    other = withSecondOpinions(jobs, { adapter: 'codex', models: { standard: { model: 'gpt-x' } } }),
    claude = withSecondOpinions(jobs, { adapter: 'claude', models: {} });
  assert.equal(again[2].scopeHash, planned[2].scopeHash, 'deterministic');
  assert.notEqual(other[2].scopeHash, planned[2].scopeHash, 'another second-reviewer model re-reviews');
  assert.notEqual(claude[2].scopeHash, planned[2].scopeHash, 'another second-reviewer adapter re-reviews');
});

test('prioritizePendingScopes keeps an architecture twin behind its primary', () => {
  const arch = { id: 'architecture-security', kind: 'architecture', files: ['package.json'] },
    twin = { ...arch, id: 'architecture-security~second', secondOpinion: true },
    src = { id: 'source-src', kind: 'source', files: ['src/app.mjs'] };
  assert.deepEqual(
    prioritizePendingScopes([arch, twin, src]).map(j => j.id),
    ['source-src', 'architecture-security', 'architecture-security~second'],
  );
  assert.deepEqual(
    prioritizePendingScopes([arch, src]).map(j => j.id),
    ['source-src', 'architecture-security'],
    'unchanged without twins',
  );
});

test('callOptionsFor routes twin review calls to the second reviewer; producer calls stay with the agent', () => {
  const options = resolveExecutionOptions({
    adapter: 'claude',
    secondReviewAdapter: 'codex',
    secondReviewModels: { standard: { model: 'gpt-x', effort: 'high' } },
  });
  const twin = { id: 'architecture-security~second', kind: 'architecture', secondOpinion: true, files: [] },
    primary = { id: 'architecture-security', kind: 'architecture', files: [] };
  const second = callOptionsFor(options, twin, true);
  assert.equal(second.adapter, 'codex');
  assert.equal(second.clientMode, 'codex-exec');
  assert.deepEqual(second.models, { standard: { model: 'gpt-x', effort: 'high' } });
  assert.deepEqual(secondReviewerOptions(options), second);
  assert.equal(
    callOptionsFor(options, primary, true).adapter,
    'claude',
    'the primary review keeps the reviewer (here the agent)',
  );
  assert.equal(callOptionsFor(options, twin, false), options, "a producer call is the agent's work");
  for (const kind of ['repair', 'repair-plan', 'visual-diagnosis'])
    assert.equal(callOptionsFor(options, { id: kind, kind, secondOpinion: true }, true), options, kind);
  const codexAgent = resolveExecutionOptions({
    adapter: 'codex',
    clientMode: 'codex-interactive',
    reviewAdapter: 'claude',
    secondReviewAdapter: 'codex',
  });
  assert.equal(
    callOptionsFor(codexAgent, twin, true).clientMode,
    'codex-interactive',
    "the agent's own provider keeps its client mode",
  );
  assert.equal(callOptionsFor(codexAgent, primary, true).adapter, 'claude');
});

test('quota roles: a twin uses the role of its provider, or the otherwise unused reviewer slot', () => {
  const state = options => ({ options: resolveExecutionOptions(options) }),
    twin = { id: 'x~second', kind: 'architecture', secondOpinion: true, files: [] },
    primary = { id: 'x', kind: 'architecture', files: [] };
  const solo = state({ adapter: 'claude', secondReviewAdapter: 'codex' });
  assert.equal(quotaRole(solo, twin, true), 'reviewer');
  assert.equal(quotaRole(solo, primary, true), 'agent');
  assert.equal(quotaRole(solo, twin, false), 'agent');
  assert.equal(roleOptions(solo, 'reviewer').adapter, 'codex', 'the unused reviewer slot carries the second reviewer');
  assert.equal(roleOptions(solo, 'agent').adapter, 'claude');
  const split = state({ adapter: 'claude', reviewAdapter: 'codex', secondReviewAdapter: 'claude' });
  assert.equal(quotaRole(split, twin, true), 'agent');
  assert.equal(quotaRole(split, primary, true), 'reviewer');
  assert.equal(roleOptions(split, 'reviewer').adapter, 'codex');
  const toReviewer = state({
    adapter: 'claude',
    reviewAdapter: 'codex',
    secondReviewAdapter: 'codex',
    secondReviewModels: { standard: { model: 'other' } },
  });
  assert.equal(quotaRole(toReviewer, twin, true), 'reviewer');
  const same = state({
    adapter: 'claude',
    secondReviewAdapter: 'claude',
    secondReviewModels: { standard: { model: 'other' } },
  });
  assert.equal(quotaRole(same, twin, true), 'agent');
  assert.equal(roleOptions(same, 'reviewer'), same.options, 'no reviewer slot in use');
  // A checkpoint saved before this change (no second-review fields) behaves exactly as before.
  const old = { options: { adapter: 'claude', models: {} } },
    oldSplit = { options: { adapter: 'claude', reviewAdapter: 'codex', reviewModels: {}, models: {} } };
  assert.equal(quotaRole(old, primary, true), 'agent');
  assert.equal(roleOptions(old, 'reviewer'), old.options);
  assert.equal(quotaRole(oldSplit, primary, true), 'reviewer');
  assert.equal(roleOptions(oldSplit, 'reviewer').adapter, 'codex');
  assert.equal(
    quotaRole(old, twin, true),
    'agent',
    'a stray twin flag without a configured second reviewer changes nothing',
  );
});

test('stage usage and expected cost keep twin calls apart', () => {
  const twin = { id: 'source-api~second', kind: 'source', secondOpinion: true };
  assert.equal(stageKey(twin, true), 'second-review');
  assert.equal(stageKey({ id: 'source-api', kind: 'source' }, true), 'source-review');
  assert.equal(stageKey(twin, false), 'repair');
  const state = { callCostMax: { source: 100 } };
  assert.equal(expectedCallTokens(state, { kind: 'source' }, true), 100);
  state.callCostMax['source~second'] = 900;
  assert.equal(expectedCallTokens(state, twin, true), 900, "the second reviewer's cost is tracked on its own");
});

test('a twin is asked only for findings in its files or its own, and a conflicting verdict keeps a finding open', () => {
  const primary = { id: 'architecture-security', kind: 'architecture', files: ['a.mjs'], scopeHash: 'p' },
    twin = { ...primary, id: 'architecture-security~second', secondOpinion: true, scopeHash: 't' };
  const base = {
    manifest: { files: ['a.mjs', 'b.mjs'] },
    reviewJobs: [primary, twin],
    findings: [
      { id: 'in', path: 'a.mjs', line: 1, title: 'x', status: 'open', jobId: 'architecture-security' },
      { id: 'out', path: 'b.mjs', line: 1, title: 'y', status: 'open', jobId: 'architecture-security' },
      { id: 'own', path: 'b.mjs', line: 2, title: 'z', status: 'open', jobId: 'architecture-security~second' },
    ],
  };
  assert.deepEqual(
    sourceFindingsForReview(base, twin).map(f => f.id),
    ['in', 'own'],
  );
  assert.deepEqual(
    sourceFindingsForReview(base, primary).map(f => f.id),
    ['in', 'out'],
  );
  const state = {
    ...base,
    revision: 'r',
    reviews: [{ jobId: twin.id, scopeHash: 't', revision: 'r', findings: [], priorVerdicts: { in: 'unresolved' } }],
  };
  applyReviewVerdicts(state, new Map([['in', { status: 'resolved', evidence: 'fixed' }]]), {
    jobId: primary.id,
    scopeHash: 'p',
    log: 'l',
    logHash: 'h',
  });
  assert.equal(state.findings[0].status, 'open', 'one resolved and one unresolved verdict keep the finding open');
});

test('budget plans count twin jobs', () => {
  const jobs = [
    { id: 'source-0', kind: 'source', files: ['a'], scopeHash: 'a' },
    { id: 'architecture-security', kind: 'architecture', files: ['a'], scopeHash: 'b' },
  ];
  const manifest = { files: ['a'], checks: [] };
  const planned = withSecondOpinions(jobs, { adapter: 'codex', models: {} });
  const plan = reviewBudgetPlan(manifest, { mode: 'fix', jobs: planned, maxAgentCalls: 10 });
  assert.equal(plan.totalScopes, 3);
  assert.equal(plan.pendingScopes, 3);
  assert.equal(plan.secondOpinionScopes, 1);
  assert.equal(plan.repairRoundReserve, 1 + 3, 'the final review after a repair includes the twin');
  assert.equal(reviewBudgetPlan(manifest, { mode: 'fix', jobs, maxAgentCalls: 10 }).secondOpinionScopes, 0);
});

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-second-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
  );
  await writeFile(join(root, 'app.mjs'), 'export const answer=43;\n');
  await writeFile(
    join(root, 'checks/public.mjs'),
    "import assert from 'node:assert/strict';import {answer} from '../app.mjs';assert.equal(answer,43);\n",
  );
  await writeFile(join(root, 'TASK.md'), 'Export 43. Original validation is immutable.\n');
  return {
    root,
    state: await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      secondReviewAdapter: 'codex',
      secondReviewModels: { standard: { model: 'gpt-second', effort: 'high' } },
      ...options,
    }),
  };
}
const executeCheck = async check => ({
  command: check.command,
  status: 'passed',
  exitCode: 0,
  output: 'ok',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});
/** Clean reviews from every reviewer, except that `secondFinds` makes the codex reviewer report a gap the others miss and `secondFails`
 * makes it fail. */
function agent(calls, { secondFinds = false, secondFails = false, secondQuota = false } = {}) {
  return async o => {
    calls.push({
      adapter: o.adapter,
      readOnly: o.readOnly,
      model: o.model ?? null,
      effort: o.effort ?? null,
      clientMode: o.clientMode ?? null,
      prompt: o.prompt,
    });
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (o.adapter === 'codex' && secondFails)
      return { status: 'failed', reason: 'second reviewer crashed', usage, text: '' };
    if (o.adapter === 'codex' && secondQuota)
      return {
        status: 'quota',
        reason: 'rate_limit',
        retryAt: new Date(Date.now() + 3600000).toISOString(),
        usage: null,
        text: '',
      };
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    const findings =
      o.adapter === 'codex' && secondFinds && paths.includes('app.mjs')
        ? [
            {
              path: 'app.mjs',
              line: 1,
              title: 'Origin check accepts empty userinfo',
              severity: 'high',
              expected: 'Reject http://@localhost',
              actual: 'Accepted',
              reproduction: ['Send Origin: http://@localhost'],
              evidence: ['app.mjs:1'],
            },
          ]
        : [];
    return withVerdicts(o.prompt, {
      status: 'completed',
      usage,
      text: JSON.stringify({
        reviewedFiles: paths,
        reviewedCriteria: ['TASK.md'],
        ...(o.reviewObjectives ? { reviewedObjectives: o.reviewObjectives } : {}),
        findings,
      }),
    });
  };
}

test('createTask plans twins only when enabled, and only for high-risk scopes', async t => {
  const off = await fixture(t, { secondReviewAdapter: undefined, secondReviewModels: undefined });
  assert.ok(!off.state.reviewJobs.some(j => j.secondOpinion), 'off by default');
  const on = await fixture(t);
  const twins = on.state.reviewJobs.filter(j => j.secondOpinion);
  assert.ok(twins.length >= 1);
  assert.ok(
    twins.every(
      j =>
        j.id.endsWith('~second') && on.state.reviewJobs.some(p => p.id + '~second' === j.id && isHighRiskReviewJob(p)),
    ),
  );
  assert.ok(
    on.state.reviewJobs
      .filter(j => !j.secondOpinion && !isHighRiskReviewJob(j))
      .every(j => !on.state.reviewJobs.some(x => x.id === j.id + '~second')),
    'low-risk scopes get no twin',
  );
  const plain = buildReviewJobs(on.state.manifest, on.state.skillHash, {
    strategy: on.state.options.reviewStrategy,
    reviewContext: on.state.options.reviewContext,
  });
  assert.deepEqual(
    on.state.reviewJobs.filter(j => !j.secondOpinion).map(j => [j.id, j.scopeHash]),
    plain.map(j => [j.id, j.scopeHash]),
    'primary jobs keep their cache identity',
  );
  // A plan built from the manifest alone counts the twins when given the second reviewer.
  const planned = reviewBudgetPlan(on.state.manifest, {
    reviewStrategy: on.state.options.reviewStrategy,
    reviewContext: on.state.options.reviewContext,
    secondReview: { adapter: 'codex', models: {} },
  });
  assert.equal(planned.totalScopes, on.state.reviewJobs.length);
  assert.equal(planned.secondOpinionScopes, twins.length);
  assert.equal(
    reviewBudgetPlan(on.state.manifest, {
      reviewStrategy: on.state.options.reviewStrategy,
      reviewContext: on.state.options.reviewContext,
    }).totalScopes,
    plain.length,
  );
});

test('a twin record made by another reviewer is not second-opinion evidence', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal((await statusReport(f.state)).gate.status, 'Verified');
  for (const r of f.state.reviews.filter(r => r.jobId.endsWith('~second'))) r.reviewAdapter = 'claude';
  const report = await statusReport(f.state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(
    report.gate.reasons.some(r => /not reviewed by the configured second reviewer \(codex\): .*~second/.test(r)),
    JSON.stringify(report.gate.reasons),
  );
});

test('a resumed task keeps current twin reviews instead of paying for them again', async t => {
  const f = await fixture(t, { reviewAdapter: 'codex', secondReviewAdapter: 'claude', secondReviewModels: {} }),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  const before = calls.length;
  f.state.status = 'pending';
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(
    calls.length,
    before,
    'no review is dispatched again: ' + JSON.stringify(calls.slice(before).map(c => c.adapter)),
  );
  assert.ok(
    !(f.state.events ?? []).some(e => e.type === 'route-mismatch-rereview'),
    "the twin review by the second reviewer stays current on resume, not dropped as another reviewer's",
  );
  assert.equal(f.state.status, 'verified', f.state.stopReason);
});

test('a finding only the second reviewer reports reaches the task, and twin calls run on the second reviewer', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls, { secondFinds: true }) });
  const reviews = calls.filter(c => c.readOnly !== false);
  assert.ok(
    reviews.some(c => c.adapter === 'claude'),
    'primary reviews ran on the agent',
  );
  const second = reviews.filter(c => c.adapter === 'codex');
  assert.equal(second.length, f.state.reviewJobs.filter(j => j.secondOpinion).length, 'one call per twin');
  assert.ok(
    second.every(c => c.model === 'gpt-second' && c.effort === 'high' && c.clientMode === 'codex-exec'),
    JSON.stringify(second.map(({ prompt, ...c }) => c)),
  );
  const found = f.state.findings.find(x => x.title === 'Origin check accepts empty userinfo');
  assert.ok(found, "the twin's finding is a task finding");
  assert.match(found.jobId, /~second$/);
  const twinRecord = f.state.reviews.find(r => r.jobId.endsWith('~second'));
  assert.equal(twinRecord.reviewAdapter, 'codex');
  const report = await statusReport(f.state);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(report.gate.reasons.some(r => /Review reported findings: .*~second/.test(r)));
  assert.equal(report.routing.secondReviewer.adapter, 'codex');
  assert.ok(report.usageByStage['second-review']?.calls >= 1, 'twin usage is its own stage');
  assert.ok(
    report.calls.filter(c => c.job.endsWith('~second')).every(c => c.adapter === 'codex' && c.secondOpinion === true),
  );
});

test('a clean run is Verified only with both the primary and the twin review', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  const report = await statusReport(f.state);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.totalScopes, f.state.reviewJobs.length);
  assert.equal(report.scopeCoverage.secondOpinionScopes, f.state.reviewJobs.filter(j => j.secondOpinion).length);
  // Another second-reviewer model is a new second opinion: the twins are unreviewed again, the primaries stay current.
  f.state.options = { ...f.state.options, secondReviewModels: { standard: { model: 'gpt-other' } } };
  await saveTask(f.state);
  const changed = await statusReport(f.state);
  assert.notEqual(changed.gate.status, 'Verified');
  assert.ok(
    changed.scopeCoverage.unreviewedScopes.length > 0 &&
      changed.scopeCoverage.unreviewedScopes.every(s => s.secondOpinion === true && s.id.endsWith('~second')),
    JSON.stringify(changed.scopeCoverage.unreviewedScopes),
  );
});

test("with a separate reviewer the second reviewer may share the agent's provider and its review counts", async t => {
  const f = await fixture(t, {
      reviewAdapter: 'codex',
      reviewModels: { standard: { model: 'gpt-review' } },
      secondReviewAdapter: 'claude',
      secondReviewModels: { standard: { model: 'opus-second' } },
    }),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  const twinCalls = calls.filter(c => c.adapter === 'claude' && c.readOnly !== false);
  assert.ok(twinCalls.length >= 1 && twinCalls.every(c => c.model === 'opus-second'));
  assert.equal(
    (await statusReport(f.state)).gate.status,
    'Verified',
    'the twin reviewed by the second reviewer, not the configured reviewer, is current evidence',
  );
});

test('a failed twin leaves its scope incomplete', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls, { secondFails: true }) });
  assert.notEqual(f.state.status, 'verified');
  const report = await statusReport(f.state);
  assert.notEqual(report.gate.status, 'Verified');
  const twinIds = f.state.reviewJobs.filter(j => j.secondOpinion).map(j => j.id);
  assert.ok(
    twinIds.every(id => report.gate.reasons.includes('Area unreviewed: ' + id)),
    JSON.stringify(report.gate.reasons),
  );
  assert.ok(report.scopeCoverage.unreviewedScopes.some(s => twinIds.includes(s.id) && s.secondOpinion === true));
});

test('a second-reviewer quota in the unused reviewer slot waits for that provider', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls, { secondQuota: true }) });
  assert.equal(f.state.status, 'waiting_limit', f.state.stopReason);
  assert.equal(f.state.waitingQuotaRole, 'reviewer');
  assert.equal(f.state.waitingQuotaAdapter, 'codex');
  const report = await statusReport(f.state);
  assert.equal(report.quotaRecovery.byRole.reviewer?.adapter, 'codex');
});

test('the budget-fit stop counts twins', async t => {
  const f = await fixture(t, { maxAgentCalls: 2, requireScopeBudgetFit: true }),
    calls = [];
  const scopes = f.state.reviewJobs.length;
  assert.ok(scopes > 2);
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(f.state.status, 'blocked');
  assert.match(f.state.stopReason, new RegExp('needs ' + scopes + ' call\\(s\\) \\(' + scopes + ' review scope'));
  assert.equal(calls.length, 0);
});

test('a task saved before second reviews plans and reviews exactly as before', async t => {
  const f = await fixture(t, { secondReviewAdapter: undefined, secondReviewModels: undefined }),
    calls = [];
  delete f.state.options.secondReviewAdapter;
  delete f.state.options.secondReviewModels;
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  assert.ok(calls.every(c => c.adapter === 'claude'));
  assert.ok(!f.state.reviewJobs.some(j => j.secondOpinion));
  const report = await statusReport(f.state);
  assert.equal(report.routing.secondReviewer, undefined);
  assert.equal(reviewerOptions(f.state.options).adapter, 'claude');
});

test('status names the second reviewer and marks twin scopes', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { executeCheck, invokeAgent: agent(calls, { secondFails: true }) });
  const report = await statusReport(f.state);
  const twin = report.scopeCoverage.unreviewedScopes.find(s => s.secondOpinion);
  assert.ok(twin);
  assert.equal(twin.primary, twin.id.replace(/~second$/, ''));
  const raw = JSON.parse(await readFile(join(f.root, '.chalko/task.json'), 'utf8'));
  assert.equal(raw.options.secondReviewAdapter, 'codex', 'persisted');
});

import { readOwnerRecord } from '../scripts/chalko/owner-records.mjs';
test('a second review on the same provider and default model as the first review is rejected, including after a resume that switches --agent', () => {
  assert.throws(
    () => resolveExecutionOptions({ adapter: 'codex', secondReviewAdapter: 'codex' }, { requireModel: false }),
    /same provider and default model/,
  );
  assert.throws(
    () =>
      resolveExecutionOptions(
        { adapter: 'codex', secondReviewAdapter: 'codex', secondReviewModels: {} },
        { requireModel: false },
      ),
    /same provider and default model/,
    'a task started with --agent claude saves codex; resume --agent codex must not silently keep it',
  );
  const ok = resolveExecutionOptions(
    { adapter: 'codex', secondReviewAdapter: 'codex', secondReviewModels: { standard: { model: 'gpt-6.2-sol' } } },
    { requireModel: false },
  );
  assert.equal(ok.secondReviewAdapter, 'codex', 'the same provider with an explicit other model is allowed');
  assert.equal(
    resolveExecutionOptions({ adapter: 'claude', secondReview: true }, { requireModel: false }).secondReviewAdapter,
    'codex',
  );
  assert.throws(
    () =>
      resolveExecutionOptions(
        {
          adapter: 'claude',
          models: { standard: { model: 'sonnet-x', effort: 'high' } },
          secondReviewAdapter: 'claude',
          secondReviewModels: { standard: { model: 'sonnet-x', effort: 'high' } },
        },
        { requireModel: false },
      ),
    /same provider and default model/i,
  );
  const diffEffort = resolveExecutionOptions(
    {
      adapter: 'claude',
      models: { standard: { model: 'sonnet-x', effort: 'medium' } },
      secondReviewAdapter: 'claude',
      secondReviewModels: { standard: { model: 'sonnet-x', effort: 'high' } },
    },
    { requireModel: false },
  );
  assert.equal(diffEffort.secondReviewAdapter, 'claude');
});
test('statusReport distinguishes independent session from provider or profile difference', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-second-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'auth.mjs'), 'export const check = req => req.headers.authorization;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'claude',
    models: { standard: { model: 'sonnet-x', effort: 'medium' } },
    secondReviewAdapter: 'claude',
    secondReviewModels: { standard: { model: 'sonnet-x', effort: 'high' } },
    trustChecks: true,
    concurrency: 1,
  });
  const report = await statusReport(state);
  assert.equal(report.routing.secondReviewer.independentSession, true);
  assert.equal(report.routing.secondReviewer.profileRelation, 'different-profile');
});
test('the second review is bound to the owner authority record, so deleting it from task.json cannot turn it off', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-second-authority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const a=1;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'claude',
    secondReview: true,
    trustChecks: true,
    concurrency: 1,
  });
  const record = await readOwnerRecord(root, 'task-authority');
  assert.deepEqual(record.current.secondReview, { adapter: 'codex', models: {} });
  const { loadTask } = await import('../scripts/chalko/harness.mjs');
  const raw = JSON.parse(await readFile(join(root, '.chalko', 'task.json'), 'utf8'));
  delete raw.options.secondReviewAdapter;
  delete raw.options.secondReviewModels;
  await writeFile(join(root, '.chalko', 'task.json'), JSON.stringify(raw));
  const loaded = await loadTask(root);
  assert.equal(loaded.options.secondReviewAdapter, 'codex', 'the owner record restores the second review');
  assert.deepEqual(loaded.options.secondReviewModels, {});
  assert.ok(state);
});
