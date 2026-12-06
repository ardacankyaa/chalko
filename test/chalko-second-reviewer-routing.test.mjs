// Second-reviewer routing: its calls are judged against its own route, its quota wait survives an agent provider switch,
// and legacy checkpoints (waiting role 'reviewer', or no saved role) still report or infer the second reviewer.
import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, loadTask, runTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { selectProviderQuota } from '../scripts/chalko/quota-profile.mjs';

const executeCheck = async check => ({
  command: check.command,
  status: 'passed',
  exitCode: 0,
  output: 'ok',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});
const clean = calls => async opts => {
  calls.push(opts.adapter);
  const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    providerInvoked: true,
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: paths,
      reviewedCriteria: [],
      ...(opts.reviewObjectives ? { reviewedObjectives: opts.reviewObjectives } : {}),
      findings: [],
      priorFindings: [],
      summary: 'clean',
      unreviewed: [],
      coverageLimits: [],
    }),
  };
};
async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-second-reviewer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await mkdir(join(dir, 'server'), { recursive: true });
  await writeFile(
    join(dir, 'server', 'auth.mjs'),
    'export function auth(req) { return Boolean(req?.headers?.authorization); }\n',
  );
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  return dir;
}
const audit = dir =>
  createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
const find = (value, key) => {
  if (!value || typeof value !== 'object') return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const v of Object.values(value)) {
    const r = find(v, key);
    if (r !== undefined) return r;
  }
  return undefined;
};

test('calls of the second reviewer are judged against its own route, not listed as having run otherwise', async t => {
  const dir = await repo(t);
  const calls = [];
  // The second reviewer runs its own model, so its calls would look misrouted if judged against the first reviewer's route.
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    secondReviewModels: { standard: { model: 'second-model-test' } },
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const state = await runTask(task, { executeCheck, invokeAgent: clean(calls) });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.ok(calls.includes('codex') && calls.includes('claude'));
  assert.ok(
    state.callLedger.some(e => e.secondOpinion === true && e.route?.model === 'second-model-test'),
    'the twin call ran on the second reviewer model',
  );
  assert.deepEqual(
    find(await statusReport(state), 'mismatchedCalls'),
    [],
    'twin calls match the second reviewer they ran on',
  );
});

test('a quota wait the second reviewer hit stays with it when the agent provider is switched', () => {
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  const state = {
    options: { adapter: 'opencode', secondReviewAdapter: 'codex' },
    status: 'waiting_limit',
    retryAt,
    retryAtSource: 'provider',
    quotaEpisodes: [{ adapter: 'codex', role: 'reviewer' }],
  };
  assert.equal(selectProviderQuota(state, 'claude'), false);
  assert.equal(state.retryAt, retryAt, "the second reviewer's deadline is not moved to the agent switch");
  assert.equal(state.providerQuotaWaits, undefined);
});

test('a legacy checkpoint waiting on the reviewer role reports the reviewer when only a second reviewer uses that role', async t => {
  const dir = await repo(t);
  const state = await audit(dir);
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  Object.assign(state, {
    status: 'waiting_limit',
    resumeAfterQuota: true,
    retryAt,
    retryAtSource: 'provider',
    waitingQuotaRole: 'reviewer',
    waitingQuotaAdapter: 'codex',
    stopReason: 'Codex weekly cap',
  });
  delete state.quotaWaits;
  await saveTask(state);
  const report = await statusReport(await loadTask(dir));
  assert.equal(report.stop?.kind, 'quota_wait', JSON.stringify(report.stop));
  assert.equal(report.stop.role, 'reviewer');
});

test('a legacy checkpoint with no saved role infers the second reviewer from its unsettled quota episode', async t => {
  const dir = await repo(t);
  const state = await audit(dir);
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  Object.assign(state, {
    status: 'waiting_limit',
    resumeAfterQuota: true,
    retryAt,
    retryAtSource: 'provider',
    stopReason: 'Codex weekly cap',
    quotaEpisodes: [{ adapter: 'codex', role: 'reviewer' }],
  });
  delete state.quotaWaits;
  delete state.waitingQuotaRole;
  delete state.waitingQuotaAdapter;
  await saveTask(state);
  const report = await statusReport(await loadTask(dir));
  assert.equal(report.stop?.kind, 'quota_wait', JSON.stringify(report.stop));
  assert.equal(report.stop.role, 'reviewer');
});
