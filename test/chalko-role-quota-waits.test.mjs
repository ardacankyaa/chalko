import './support/owner-data.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, loadTask, runTask, saveTask, statusReport, QUOTA_RECHECK_MS } from '../scripts/chalko/harness.mjs';
import { nextStep } from '../scripts/chalko/handoff.mjs';
import { formatStatusLine } from '../scripts/chalko/status-line.mjs';

// Per-role quota waits and reporting when --review-agent is configured.
// All tests use synthetic fixtures and fake providers (zero live model calls).

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-role-quota-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
  );
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'checks/public.mjs'),
    "import assert from 'node:assert/strict';import {answer} from '../app.mjs';assert.equal(answer,43);\n",
  );
  await writeFile(join(root, 'TASK.md'), 'Export 43. Original validation is immutable.\n');
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    reviewAdapter: 'codex',
    reviewModels: { standard: { model: 'gpt-review', effort: 'high' } },
    trustChecks: true,
    concurrency: 1,
    repairStrategy: 'native',
    maxIterations: 2,
    ...options,
  });
  return { root, state };
}

async function reviewResponse(root, o) {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  const broken = (await readFile(join(root, 'app.mjs'), 'utf8')).includes('42');
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 4, outputTokens: 2 },
      text: JSON.stringify({
        reviewedFiles: paths,
        reviewedCriteria: ['TASK.md'],
        ...(o.reviewObjectives ? { reviewedObjectives: o.reviewObjectives } : {}),
        findings:
          broken && paths.includes('app.mjs')
            ? [
                {
                  path: 'app.mjs',
                  line: 1,
                  title: 'Wrong answer',
                  severity: 'high',
                  expected: '43',
                  actual: '42',
                  reproduction: ['node checks/public.mjs'],
                  evidence: ['app.mjs:1'],
                },
              ]
            : [],
      }),
    },
    () => broken,
  );
}

test('reviewer quota wait records under reviewer role and names codex/reviewer in statusReport, handoff and status-line', async t => {
  const { state } = await fixture(t);
  const retryAt = new Date(Date.now() + 30 * 60000).toISOString();
  const calls = [];
  await runTask(state, {
    invokeAgent: async o => {
      calls.push({ adapter: o.adapter, readOnly: o.readOnly, purpose: o.purpose ?? null });
      if (o.adapter === 'codex')
        return { status: 'quota', providerInvoked: true, reason: 'rate_limit', retryAt, usage: null, text: '' };
      throw Error('agent should not be called while reviewer is blocked on initial review');
    },
  });

  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.waitingQuotaRole, 'reviewer');
  assert.equal(state.waitingQuotaAdapter, 'codex');
  assert.equal(state.retryAt, retryAt);
  assert.equal(state.retryAtSource, 'provider');
  assert.equal(state.resumeAfterQuota, true);
  assert.equal(state.quotaWaits?.reviewer?.adapter, 'codex');
  assert.equal(state.quotaWaits?.reviewer?.role, 'reviewer');
  assert.equal(state.quotaWaits?.reviewer?.retryAt, retryAt);
  assert.equal(state.quotaWaits?.agent, undefined, 'reviewer quota must not touch agent wait slot');

  const report = await statusReport(state);
  assert.equal(
    report.quotaRecovery.adapter,
    'codex',
    'quotaRecovery must name the waiting reviewer adapter, not claude',
  );
  assert.equal(report.quotaRecovery.role, 'reviewer');
  assert.equal(report.quotaRecovery.waiting, true);
  assert.equal(report.quotaRecovery.retryAt, retryAt);
  assert.equal(report.quotaRecovery.byRole?.reviewer?.adapter, 'codex');
  assert.equal(report.quotaRecovery.byRole?.reviewer?.waiting, true);
  assert.equal(report.quotaRecovery.byRole?.reviewer?.retryAt, retryAt);
  assert.equal(report.quotaRecovery.byRole?.agent?.adapter, 'claude');
  assert.equal(report.quotaRecovery.byRole?.agent?.waiting, false);
  assert.equal(report.quotaRecovery.byRole?.agent?.retryAt, null);

  assert.equal(report.stop?.kind, 'quota_wait');
  assert.equal(report.stop?.role, 'reviewer');
  assert.equal(report.stop?.adapter, 'codex');
  assert.equal(report.stop?.retryAt, retryAt);

  const step = nextStep(state, report);
  assert.match(report.handoff?.next?.text ?? '', /reviewer.*codex|codex.*reviewer/i);
  assert.match(step?.text ?? '', /reviewer.*codex|codex.*reviewer/i);

  const line = formatStatusLine(report);
  assert.match(line, /quota wait \(reviewer codex\)/);
  assert.ok(line.length <= 200, 'status line stays within 200-char bound: ' + line.length);

  // Control sequences injected in report stop/quotaRecovery fields remain stripped and bounded.
  const dirty = formatStatusLine({
    ...report,
    stop: { ...report.stop, role: 'reviewer\u001b[31m', adapter: 'codex\u0007' + 'x'.repeat(250) },
  });
  assert.doesNotMatch(dirty, /[\u0000-\u001f\u007f-\u009f]/);
  assert.ok(dirty.length <= 200);
});

test('quotaRechecks counters are independent per role and completion resets only that role', async t => {
  const { root, state } = await fixture(t);
  // Step 1: Complete initial review on reviewer (codex) with a finding, then let agent (claude) hit a headerless quota rejection -> 5 min (attempt 1).
  let phase = 1;
  const beforeAgent = Date.now();
  await runTask(state, {
    invokeAgent: async o => {
      if (o.adapter === 'codex') return reviewResponse(root, o);
      if (phase === 1) return { status: 'quota', providerInvoked: false, reason: 'rate_limit', usage: null, text: '' };
      throw Error('unexpected call');
    },
  });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.waitingQuotaRole, 'agent');
  assert.equal(state.quotaWaits?.agent?.quotaRechecks, 1);
  assert.equal(state.quotaWaits?.reviewer, undefined);
  const agentWake1 = Date.parse(state.quotaWaits.agent.retryAt);
  assert.ok(
    agentWake1 >= beforeAgent + QUOTA_RECHECK_MS[0] && agentWake1 <= Date.now() + QUOTA_RECHECK_MS[0],
    'agent starts at 5 min recheck',
  );

  // Step 2: Edit app.mjs so a new source review is needed while agent is still waiting; reviewer hits a headerless quota rejection -> MUST start at 5 min (attempt 1), NOT 15 min!
  await writeFile(join(root, 'app.mjs'), 'export const answer=42; // changed\n');
  phase = 2;
  const beforeReviewer = Date.now();
  await runTask(state, {
    invokeAgent: async o => {
      if (o.adapter === 'codex')
        return { status: 'quota', providerInvoked: true, reason: 'usage_limit_reached', usage: null, text: '' };
      throw Error('agent must not be dispatched while its wait is active');
    },
  });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.waitingQuotaRole, 'reviewer');
  assert.equal(state.quotaWaits?.reviewer?.quotaRechecks, 1, 'reviewer gets its own counter starting at 1');
  assert.equal(state.quotaWaits?.agent?.quotaRechecks, 1, 'agent counter stays untouched at 1');
  const reviewerWake1 = Date.parse(state.quotaWaits.reviewer.retryAt);
  assert.ok(
    reviewerWake1 >= beforeReviewer + QUOTA_RECHECK_MS[0] && reviewerWake1 < beforeReviewer + QUOTA_RECHECK_MS[1],
    'reviewer starts at 5 min, not 15 min',
  );

  // Step 3: Elapse ONLY reviewer's wait; reviewer completes its review -> resets ONLY reviewer's quotaRechecks, leaving agent's at 1.
  state.quotaWaits.reviewer.retryAt = new Date(Date.now() - 1000).toISOString();
  state.retryAt = state.quotaWaits.reviewer.retryAt;
  await saveTask(state);
  let reloaded = await loadTask(root);
  await runTask(reloaded, {
    invokeAgent: async o => {
      if (o.adapter === 'codex') return reviewResponse(root, o);
      throw Error('agent wait is still active; agent must not be dispatched');
    },
  });
  assert.equal(reloaded.status, 'waiting_limit');
  assert.equal(reloaded.waitingQuotaRole, 'agent', 'after reviewer finishes, task parks on active agent wait');
  assert.equal(
    reloaded.quotaWaits?.reviewer?.quotaRechecks,
    undefined,
    'completed reviewer call cleared reviewer quotaRechecks',
  );
  assert.equal(reloaded.quotaWaits?.agent?.quotaRechecks, 1, 'reviewer completion did NOT clear agent quotaRechecks');

  // Step 4: Elapse agent's wait -> agent gets a 2nd headerless quota rejection -> advances to 15 min (quotaRechecks: 2).
  reloaded.quotaWaits.agent.retryAt = new Date(Date.now() - 1000).toISOString();
  reloaded.retryAt = reloaded.quotaWaits.agent.retryAt;
  await saveTask(reloaded);
  reloaded = await loadTask(root);
  const beforeAgent2 = Date.now();
  await runTask(reloaded, {
    invokeAgent: async o => {
      if (o.adapter === 'claude')
        return { status: 'quota', providerInvoked: false, reason: 'rate_limit', usage: null, text: '' };
      throw Error('reviewer already current; no reviewer dispatch expected');
    },
  });
  assert.equal(reloaded.status, 'waiting_limit');
  assert.equal(reloaded.waitingQuotaRole, 'agent');
  assert.equal(reloaded.quotaWaits?.agent?.quotaRechecks, 2, 'agent advances to attempt 2');
  const agentWake2 = Date.parse(reloaded.quotaWaits.agent.retryAt);
  assert.ok(
    agentWake2 >= beforeAgent2 + QUOTA_RECHECK_MS[1] && agentWake2 <= Date.now() + QUOTA_RECHECK_MS[1],
    'agent second recheck waits 15 min',
  );
});

test('headerless reviewer quota first does not advance agent first recheck, and agent completion does not reset reviewer counter', async t => {
  const { root, state } = await fixture(t, { repairStrategy: 'proposal' });
  // 1. Reviewer hits 1 headerless quota rejection (5 min, quotaRechecks: 1).
  const t0 = Date.now();
  await runTask(state, {
    invokeAgent: async o => {
      assert.equal(o.adapter, 'codex');
      return { status: 'quota', providerInvoked: true, reason: 'usage_limit_reached', usage: null, text: '' };
    },
  });
  assert.equal(state.quotaWaits?.reviewer?.quotaRechecks, 1);
  assert.ok(Date.parse(state.quotaWaits.reviewer.retryAt) >= t0 + QUOTA_RECHECK_MS[0]);

  // 2. Now complete reviews cleanly (simulating a state where reviewer completed once, then later got 1 recheck),
  // or run repair-plan (readOnly: true, producer call -> 'agent' role!) while reviewer has quotaRechecks: 1.
  state.quotaWaits.reviewer.retryAt = new Date(Date.now() - 1000).toISOString();
  state.retryAt = state.quotaWaits.reviewer.retryAt;
  await saveTask(state);
  let reloaded = await loadTask(root);
  let repairPlanCalls = 0;
  // Run reviewer to get findings, then put reviewer back to quotaRechecks: 1 with active wait, and let repair-plan (readOnly producer call!) hit headerless quota.
  await runTask(reloaded, {
    invokeAgent: async o => {
      if (o.adapter === 'codex') return reviewResponse(root, o);
      // First proposal call (readOnly: true, kind: 'repair-plan') -> must map to 'agent' role!
      repairPlanCalls++;
      // Seed reviewer recheck=1 before agent rejects so we prove agent starts at 1, not 2.
      reloaded.quotaWaits = {
        ...(reloaded.quotaWaits ?? {}),
        reviewer: {
          role: 'reviewer',
          adapter: 'codex',
          quotaRechecks: 1,
          retryAt: new Date(Date.now() + 10 * 60000).toISOString(),
          retryAtSource: 'recheck',
          resumeAfterQuota: true,
          reason: 'usage_limit_reached',
        },
      };
      return { status: 'quota', providerInvoked: true, reason: 'rate_limit', usage: null, text: '' };
    },
  });
  assert.equal(repairPlanCalls, 1);
  assert.equal(
    reloaded.waitingQuotaRole,
    'agent',
    'repair-plan (readOnly producer) must record under agent role, not reviewer',
  );
  assert.equal(
    reloaded.quotaWaits?.agent?.quotaRechecks,
    1,
    'agent starts at 1 (5 min) even when reviewer has quotaRechecks: 1',
  );
  assert.equal(reloaded.quotaWaits?.reviewer?.quotaRechecks, 1, 'reviewer quotaRechecks stays 1');

  // 3. Elapse agent wait and let agent complete repair-plan (with a valid proposal edit) -> resets ONLY agent's quotaRechecks!
  reloaded.quotaWaits.agent.retryAt = new Date(Date.now() - 1000).toISOString();
  reloaded.retryAt = reloaded.quotaWaits.agent.retryAt;
  await saveTask(reloaded);
  reloaded = await loadTask(root);
  const appHash = reloaded.manifest.fileHashes['app.mjs'];
  await runTask(reloaded, {
    invokeAgent: async o => {
      assert.equal(o.adapter, 'claude', 'only agent should run while reviewer wait is active');
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 5, outputTokens: 5 },
        text: JSON.stringify({
          needsNative: false,
          summary: 'Fix answer',
          edits: [{ path: 'app.mjs', expectedHash: appHash, content: 'export const answer=43;\n' }],
        }),
      };
    },
  });
  assert.equal(reloaded.quotaWaits?.agent?.quotaRechecks, undefined, 'completed agent call clears agent quotaRechecks');
  assert.equal(
    reloaded.quotaWaits?.reviewer?.quotaRechecks,
    1,
    'completed agent call preserves reviewer quotaRechecks',
  );
  assert.equal(reloaded.status, 'waiting_limit', 'after repair, post-repair re-review parks on reviewer wait');
  assert.equal(reloaded.waitingQuotaRole, 'reviewer');
  assert.equal(reloaded.waitingQuotaAdapter, 'codex');
});

test('independent role unblocking: agent wait does not block reviewer read-only review, and reviewer wait does not block agent repair when reviews are current', async t => {
  // Part 1: agent has active future wait, reviewer is ready -> reviewer runs reviews before stopping at repair time for agent's wait.
  const f1 = await fixture(t);
  const agentRetryAt = new Date(Date.now() + 45 * 60000).toISOString();
  f1.state.status = 'waiting_limit';
  f1.state.retryAt = agentRetryAt;
  f1.state.retryAtSource = 'provider';
  f1.state.resumeAfterQuota = true;
  f1.state.waitingQuotaRole = 'agent';
  f1.state.waitingQuotaAdapter = 'claude';
  f1.state.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: agentRetryAt,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'rate_limit',
    },
  };
  await saveTask(f1.state);

  const calls1 = [];
  let s1 = await loadTask(f1.root);
  await runTask(s1, {
    invokeAgent: async o => {
      calls1.push({ adapter: o.adapter, readOnly: o.readOnly });
      if (o.adapter === 'codex') return reviewResponse(f1.root, o);
      throw Error('agent must not be called while agent quota wait is active');
    },
  });
  assert.ok(
    calls1.length >= 1 && calls1.every(c => c.adapter === 'codex'),
    'reviewer ran read-only reviews while agent waited',
  );
  assert.ok(s1.reviews.length >= 1, 'reviewer reviews were persisted');
  assert.equal(s1.status, 'waiting_limit', 'task parked at repair time for agent wait');
  assert.equal(s1.waitingQuotaRole, 'agent');
  assert.equal(s1.waitingQuotaAdapter, 'claude');
  assert.equal(s1.retryAt, agentRetryAt);
  assert.equal(s1.resumeAfterQuota, true);

  // Part 2: reviews are already complete with an open finding; reviewer now has active future wait while agent is ready -> agent repair proceeds, then parks for reviewer re-review!
  const reviewerRetryAt = new Date(Date.now() + 45 * 60000).toISOString();
  delete s1.quotaWaits.agent;
  s1.quotaWaits.reviewer = {
    role: 'reviewer',
    adapter: 'codex',
    retryAt: reviewerRetryAt,
    retryAtSource: 'provider',
    resumeAfterQuota: true,
    reason: 'usage_limit_reached',
  };
  s1.waitingQuotaRole = 'reviewer';
  s1.waitingQuotaAdapter = 'codex';
  s1.retryAt = reviewerRetryAt;
  s1.retryAtSource = 'provider';
  s1.resumeAfterQuota = true;
  s1.status = 'waiting_limit';
  await saveTask(s1);

  const calls2 = [];
  s1 = await loadTask(f1.root);
  await runTask(s1, {
    invokeAgent: async o => {
      calls2.push({ adapter: o.adapter, readOnly: o.readOnly });
      if (o.adapter === 'claude' && o.readOnly === false) {
        await writeFile(join(f1.root, 'app.mjs'), 'export const answer=43;\n');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 10, outputTokens: 10 },
          text: 'Fixed answer to 43.',
        };
      }
      throw Error('reviewer must not be called while reviewer quota wait is active');
    },
  });
  assert.equal(calls2.length, 1, 'only agent repair ran');
  assert.equal(calls2[0].adapter, 'claude');
  assert.equal(calls2[0].readOnly, false);
  assert.match(await readFile(join(f1.root, 'app.mjs'), 'utf8'), /43/, 'agent repair actually applied');
  assert.equal(s1.status, 'waiting_limit', 'after repair, task parked for reviewer re-review wait');
  assert.equal(s1.waitingQuotaRole, 'reviewer');
  assert.equal(s1.waitingQuotaAdapter, 'codex');
  assert.equal(s1.retryAt, reviewerRetryAt);
  assert.equal(s1.resumeAfterQuota, true);
});

test('legacy task.json with top-level quota wait and no quotaWaits loads, reports cleanly, respects deadline, and clears on elapsed resume', async t => {
  const { root, state } = await fixture(t, { reviewAdapter: undefined, reviewModels: undefined });
  const futureRetryAt = new Date(Date.now() + 20 * 60000).toISOString();
  // Write an older pre-5.12 checkpoint shape (no quotaWaits, no waitingQuotaRole, no waitingQuotaAdapter).
  const taskPath = join(root, '.chalko', 'task.json');
  const legacy = JSON.parse(await readFile(taskPath, 'utf8'));
  delete legacy.options.reviewAdapter;
  delete legacy.options.reviewModels;
  delete legacy.quotaWaits;
  delete legacy.waitingQuotaRole;
  delete legacy.waitingQuotaAdapter;
  legacy.status = 'waiting_limit';
  legacy.retryAt = futureRetryAt;
  legacy.retryAtSource = 'recheck';
  legacy.quotaRechecks = 1;
  legacy.resumeAfterQuota = true;
  legacy.stopReason = 'rate_limit';
  await writeFile(taskPath, JSON.stringify(legacy, null, 2));

  // 1. Loads and reports quotaRecovery cleanly using state.options.adapter ('claude').
  let loaded = await loadTask(root);
  const report = await statusReport(loaded);
  assert.equal(report.quotaRecovery.adapter, 'claude');
  assert.equal(report.quotaRecovery.role, 'agent');
  assert.equal(report.quotaRecovery.waiting, true);
  assert.equal(report.quotaRecovery.retryAt, futureRetryAt);
  assert.equal(report.quotaRecovery.retryAtSource, 'recheck');
  assert.equal(report.quotaRecovery.quotaRechecks, 1);
  assert.equal(report.quotaRecovery.byRole?.agent?.adapter, 'claude');
  assert.equal(report.quotaRecovery.byRole?.agent?.waiting, true);
  assert.equal(report.stop?.kind, 'quota_access_check');
  assert.equal(report.stop?.adapter, 'claude');
  assert.equal(report.stop?.role, 'agent');

  // 2. Respects deadline before resuming (0 calls dispatched).
  let dispatches = 0;
  await runTask(loaded, {
    invokeAgent: async () => {
      dispatches++;
      return { status: 'completed', text: '{}' };
    },
  });
  assert.equal(dispatches, 0);
  assert.equal(loaded.status, 'waiting_limit');
  assert.equal(loaded.retryAt, futureRetryAt);

  // 3. Clears wait state on elapsed resume and verifies cleanly.
  const raw2 = JSON.parse(await readFile(taskPath, 'utf8'));
  delete raw2.quotaWaits;
  delete raw2.waitingQuotaRole;
  delete raw2.waitingQuotaAdapter;
  raw2.retryAt = new Date(Date.now() - 1000).toISOString();
  await writeFile(taskPath, JSON.stringify(raw2, null, 2));

  loaded = await loadTask(root);
  await runTask(loaded, {
    invokeAgent: async o => {
      dispatches++;
      if (o.readOnly === false) {
        await writeFile(join(root, 'app.mjs'), 'export const answer=43;\n');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 5, outputTokens: 5 },
          text: 'Fixed.',
        };
      }
      return reviewResponse(root, o);
    },
  });
  assert.ok(dispatches >= 2);
  assert.equal(loaded.status, 'verified', loaded.stopReason);
  assert.equal(loaded.retryAt, undefined);
  assert.equal(loaded.retryAtSource, undefined);
  assert.equal(loaded.resumeAfterQuota, undefined);
  assert.equal(loaded.quotaRechecks, undefined);
  assert.equal(loaded.waitingQuotaRole, undefined);
  assert.equal(loaded.waitingQuotaAdapter, undefined);
  assert.equal(loaded.quotaWaits, undefined);
});

test('agent quota wait still lets reviewer complete visualPhase before parking at visualDiagnosisPhase', async t => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  const policy = { packet: '.chalko/captures/review.json', views: ['desktop'], criteria: 'Check desktop view.' };
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-role-quota-visual-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const answer=43;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'runtime-ui', command: ['node', 'ui-check.mjs'] }], visualReview: policy }),
  );
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    reviewAdapter: 'codex',
    reviewModels: { standard: { model: 'gpt-review', effort: 'high' } },
    trustChecks: true,
    concurrency: 1,
    repairStrategy: 'native',
    maxIterations: 1,
  });
  const agentRetryAt = new Date(Date.now() + 40 * 60000).toISOString();
  state.status = 'waiting_limit';
  state.retryAt = agentRetryAt;
  state.retryAtSource = 'provider';
  state.resumeAfterQuota = true;
  state.waitingQuotaRole = 'agent';
  state.waitingQuotaAdapter = 'claude';
  state.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: agentRetryAt,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'rate_limit',
    },
  };
  await saveTask(state);

  const loaded = await loadTask(root);
  const calls = [];
  await runTask(loaded, {
    executeCheck: async ({ command }) => {
      const startedAt = new Date().toISOString();
      await mkdir(join(root, '.chalko/captures'), { recursive: true });
      await writeFile(join(root, '.chalko/captures/desktop.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: loaded.revision,
        capturedAt: startedAt,
        views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(png) }],
      });
      await writeFile(join(root, policy.packet), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      calls.push({ adapter: o.adapter, purpose: o.purpose ?? null, readOnly: o.readOnly });
      if (o.adapter === 'claude') throw Error('agent must not be called while agent quota wait is active');
      if (o.purpose === 'visual-review') {
        const imageReceipts = o.imageInputs.map(i => ({
          id: i.id,
          sha256: sha(i.data),
          width: 1,
          height: 1,
          bytes: i.data.length,
          mediaType: 'image/png',
        }));
        const assessments = ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
          (dimension, idx) => ({
            imageId: 'desktop',
            dimension,
            status: idx === 0 ? 'finding' : 'pass',
            observation: 'Checked.',
          }),
        );
        return {
          status: 'completed',
          providerInvoked: true,
          imageReceipts,
          imageCleanup: { complete: true },
          usage: { inputTokens: 8, outputTokens: 4 },
          text: JSON.stringify({
            reviewedImages: ['desktop'],
            improvementReviews: [{ imageId: 'desktop', status: 'reviewed', observation: 'ok' }],
            opportunities: [],
            assessments,
            findings: [
              {
                imageId: 'desktop',
                dimension: 'layout',
                severity: 'high',
                title: 'Header clipped',
                expected: 'Header visible',
                actual: 'Header clipped',
                reproduction: ['Open desktop view'],
              },
            ],
            summary: 'Visual check',
            limits: ['Static only.'],
          }),
        };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 4, outputTokens: 2 },
        text: JSON.stringify({ reviewedFiles: paths, findings: [], summary: 'Clean source' }),
      };
    },
  });

  assert.ok(
    calls.some(c => c.adapter === 'codex' && c.purpose === 'visual-review'),
    'reviewer ran visualPhase while agent waited',
  );
  assert.ok(
    calls.every(c => c.adapter === 'codex'),
    'agent was never called',
  );
  assert.equal(loaded.visualReviews.length, 1, 'visual review was saved');
  assert.equal(loaded.status, 'waiting_limit', 'task parked on agent wait before visualDiagnosisPhase');
  assert.equal(loaded.waitingQuotaRole, 'agent');
  assert.equal(loaded.waitingQuotaAdapter, 'claude');
  assert.equal(loaded.retryAt, agentRetryAt);
});
