import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, statusReport, saveTask } from '../scripts/chalko/harness.mjs';
import { resolveExecutionOptions, reviewerOptions } from '../scripts/chalko/execution-options.mjs';
import { parseArguments } from '../scripts/chalko.mjs';

// `chalko audit|fix --review-agent <claude|codex>` sends the independent review calls (source and visual review)
// to a reviewer the user chose explicitly, while repair, edit proposals and visual diagnosis stay with --agent. No silent fallback:
// a reviewer that cannot run stops the task as any provider failure does.

test('the reviewer is an explicit, validated option of audit and fix', () => {
  const parsed = parseArguments([
    'fix',
    '.',
    '--agent',
    'claude',
    '--review-agent',
    'codex',
    '--review-model',
    'gpt-test',
    '--review-effort',
    'high',
  ]);
  assert.equal(parsed.options.reviewAdapter, 'codex');
  assert.deepEqual(parsed.options.reviewModels, { standard: { model: 'gpt-test', effort: 'high' } });
  assert.throws(() => parseArguments(['fix', '.', '--review-effort', 'extreme']), /effort/i);
  assert.throws(() => parseArguments(['status', '.', '--review-agent', 'codex']), /review/i);
  const options = resolveExecutionOptions({
    adapter: 'claude',
    reviewAdapter: 'codex',
    reviewModels: { standard: { model: 'gpt-test', effort: 'high' } },
  });
  assert.deepEqual(reviewerOptions(options).adapter, 'codex');
  assert.deepEqual(reviewerOptions(options).models, { standard: { model: 'gpt-test', effort: 'high' } });
  assert.equal(
    reviewerOptions(resolveExecutionOptions({ adapter: 'claude' })).adapter,
    'claude',
    'without a reviewer the agent reviews, as before',
  );
  // Same provider, different model: also an explicit reviewer.
  assert.equal(
    reviewerOptions(
      resolveExecutionOptions({
        adapter: 'codex',
        reviewAdapter: 'codex',
        reviewModels: { standard: { model: 'other' } },
      }),
    ).models.standard.model,
    'other',
  );
  for (const reviewAdapter of ['api', 'opencode', 'antigravity', 'antigravity-sdk', 'unknown'])
    assert.throws(() => resolveExecutionOptions({ adapter: 'claude', reviewAdapter }), /review/i, reviewAdapter);
  for (const adapter of ['api', 'opencode', 'antigravity'])
    assert.throws(
      () =>
        resolveExecutionOptions(
          { adapter, reviewAdapter: 'codex', models: { standard: { model: 'x' } } },
          { requireModel: false },
        ),
      /review/i,
      adapter,
    );
  assert.throws(
    () => resolveExecutionOptions({ adapter: 'claude', reviewModels: { standard: { model: 'x' } } }),
    /review-agent/i,
    'a reviewer model without a reviewer is a mistake, not a no-op',
  );
});

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-review-agent-'));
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
  return {
    root,
    state: await createTask(root, 'fix', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      repairStrategy: 'native',
      maxIterations: 1,
      reviewAdapter: 'codex',
      reviewModels: { standard: { model: 'gpt-review', effort: 'high' } },
      ...options,
    }),
  };
}
function agent(f, calls, { reviewerQuota = false } = {}) {
  return async o => {
    calls.push({
      adapter: o.adapter,
      readOnly: o.readOnly,
      purpose: o.purpose ?? null,
      model: o.model ?? null,
      effort: o.effort ?? null,
    });
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (o.readOnly === false) {
      await writeFile(join(f.root, 'app.mjs'), 'export const answer=43;\n');
      return { status: 'completed', usage, text: 'Applied source change.' };
    }
    if (reviewerQuota && o.adapter === 'codex')
      return {
        status: 'quota',
        reason: 'rate_limit',
        retryAt: new Date(Date.now() + 3600000).toISOString(),
        usage: null,
        text: '',
      };
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    const broken = (await readFile(join(f.root, 'app.mjs'), 'utf8')).includes('42');
    return withVerdicts(
      o.prompt,
      {
        status: 'completed',
        usage,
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
  };
}

test('review calls go to the configured reviewer and repair stays with the agent', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { invokeAgent: agent(f, calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  const reviews = calls.filter(
      c => c.readOnly !== false && c.purpose !== 'edit-proposal' && c.purpose !== 'visual-diagnosis',
    ),
    repairs = calls.filter(c => c.readOnly === false);
  assert.ok(reviews.length >= 2, 'an initial review and a re-review after the repair');
  assert.ok(
    reviews.every(c => c.adapter === 'codex' && c.model === 'gpt-review' && c.effort === 'high'),
    'before the fix every review went to --agent: ' + JSON.stringify(reviews),
  );
  assert.ok(repairs.length >= 1 && repairs.every(c => c.adapter === 'claude'), 'repair stays with --agent');
  const report = await statusReport(f.state);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.routing.reviewer.adapter, 'codex', 'the report names who reviewed');
  assert.ok(
    report.calls.some(c => c.adapter === 'codex') && report.calls.some(c => c.adapter === 'claude'),
    'each ledger entry names its provider',
  );
});

test('reviews recorded by another reviewer are not current evidence', async t => {
  const f = await fixture(t, { reviewAdapter: undefined, reviewModels: undefined }),
    calls = [];
  await runTask(f.state, { invokeAgent: agent(f, calls) });
  assert.equal((await statusReport(f.state)).gate.status, 'Verified');
  // The same checkpoint, now configured for a separate reviewer: the agent's own reviews no longer count.
  f.state.options = {
    ...f.state.options,
    reviewAdapter: 'codex',
    reviewModels: { standard: { model: 'gpt-review', effort: 'high' } },
  };
  await saveTask(f.state);
  assert.notEqual(
    (await statusReport(f.state)).gate.status,
    'Verified',
    "before the fix reviews by --agent passed as the configured reviewer's",
  );
});

test('a reviewer quota stops the task in a quota wait bound to the reviewer', async t => {
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { invokeAgent: agent(f, calls, { reviewerQuota: true }) });
  assert.equal(f.state.status, 'waiting_limit', f.state.stopReason);
  const pinned = f.state.reviewJobs.find(j => j.quotaRoute);
  assert.equal(pinned?.quotaRoute.adapter, 'codex');
  assert.ok(
    !calls.some(c => c.adapter === 'claude' && c.readOnly !== false && c.purpose !== 'edit-proposal'),
    'no silent fallback to --agent for review',
  );
});

test('a task saved before reviewers existed keeps reviewing with its agent', async t => {
  const f = await fixture(t, { reviewAdapter: undefined, reviewModels: undefined }),
    calls = [];
  delete f.state.options.reviewAdapter;
  delete f.state.options.reviewModels;
  await runTask(f.state, { invokeAgent: agent(f, calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  assert.ok(calls.every(c => c.adapter === 'claude'));
  assert.equal((await statusReport(f.state)).routing.reviewer.adapter, 'claude');
});

test('a delta-review base is sealed with the reviewer that produced it', async t => {
  const f = await fixture(t, { reviewStrategy: 'combined-inline', reviewContext: 'inline-small' }),
    calls = [];
  await runTask(f.state, { invokeAgent: agent(f, calls) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  assert.equal(
    f.state.reviewDeltaBase?.adapter,
    'codex',
    'before the fix the base named --agent, so every later round fell back to a full review',
  );
});

test('switching the agent on resume leaves a reviewer quota wait in place', async t => {
  const { selectProviderQuota } = await import('../scripts/chalko/quota-profile.mjs');
  const f = await fixture(t),
    calls = [];
  await runTask(f.state, { invokeAgent: agent(f, calls, { reviewerQuota: true }) });
  const retryAt = f.state.retryAt;
  assert.ok(retryAt);
  f.state.options = { ...f.state.options, adapter: 'codex' };
  assert.equal(selectProviderQuota(f.state, 'claude'), false);
  assert.equal(f.state.retryAt, retryAt, "the reviewer's reset is not filed under the agent or cleared");
  assert.equal(f.state.providerQuotaWaits?.claude, undefined);
});
