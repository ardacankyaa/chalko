import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, loadTask, runTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
// An exhausted token budget, provider usage that is unknown under a token cap, and a provider timeout are distinct,
// recorded stop states, and a retry that moves a job to the deep tier is recorded. Synthetic fixtures only; the provider is faked.
async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-stop-kinds-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  return {
    root,
    state: await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, maxAgentCalls: 20, ...options }),
  };
}
const paths = o => JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
const review =
  (usage = { inputTokens: 10, outputTokens: 5 }) =>
  async o => ({
    status: 'completed',
    providerInvoked: true,
    usage,
    exitCode: 0,
    text: JSON.stringify({
      findings: [],
      reviewedFiles: paths(o),
      reviewedObjectives: ['source', 'architecture', 'security'],
      summary: 'Fixture',
    }),
  });
const elapse = async (root, state) => {
  state.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(state);
  return loadTask(root);
};

test('provider usage unknown under a token cap is its own stop state, naming the calls, the stage and the operator decision', async t => {
  let { root, state } = await fixture(t, { maxTokens: 1000 }),
    dispatches = 0;
  // A rate limit rejects the call after the provider started it: its usage is unknown, and must stay unknown, never zero.
  await runTask(state, {
    invokeAgent: async () => {
      dispatches++;
      return {
        status: 'quota',
        providerInvoked: true,
        reason: 'rate_limit',
        retryAt: new Date(Date.now() + 60000).toISOString(),
        usage: null,
        text: '',
      };
    },
  });
  state = await loadTask(root);
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.usage.unknownCalls, 1);
  state = await elapse(root, state);
  await runTask(state, {
    invokeAgent: async o => {
      dispatches++;
      return review()(o);
    },
  });
  assert.equal(dispatches, 1, 'no call is dispatched under the cap while usage is unknown');
  assert.equal(state.usage.unknownCalls, 1, 'unknown usage is not counted as zero or estimated');
  assert.match(state.stopReason, /usage unavailable/i);
  assert.match(state.stopReason, /1 call/);
  assert.match(state.stopReason, /source-review/);
  assert.match(state.stopReason, /operator decision/i);
  assert.doesNotMatch(
    state.stopReason,
    /Token budget reached/,
    'an unknown usage stop is not reported as an exhausted budget',
  );
  const unknown = state.events.filter(e => e.type === 'usage-unknown-under-cap');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].detail.unknownCalls, 1);
  assert.deepEqual(unknown[0].detail.stages, { 'source-review': 1 });
  assert.equal(unknown[0].detail.maxTokens, 1000);
  assert.ok(!state.events.some(e => e.type === 'token-budget-exhausted'));
  const report = await statusReport(state);
  assert.equal(report.stop.kind, 'usage_unknown_under_cap');
  assert.equal(report.stop.unknownCalls, 1);
  assert.deepEqual(report.stop.stages, { 'source-review': 1 });
});
test('an exhausted token budget is its own stop state with the used and capped totals', async t => {
  const { state } = await fixture(t, { maxTokens: 20 });
  let dispatches = 0;
  await runTask(state, {
    invokeAgent: async o => {
      dispatches++;
      return review({ inputTokens: 20, outputTokens: 5 })(o);
    },
  });
  assert.equal(dispatches, 1);
  assert.equal(state.usage.unknownCalls, 0);
  assert.match(state.stopReason, /Token budget reached: 25 of 20 tokens used/);
  assert.doesNotMatch(state.stopReason, /usage unavailable/i);
  const exhausted = state.events.filter(e => e.type === 'token-budget-exhausted');
  assert.equal(exhausted.length, 1);
  assert.deepEqual({ used: exhausted[0].detail.usedTokens, max: exhausted[0].detail.maxTokens }, { used: 25, max: 20 });
  assert.ok(!state.events.some(e => e.type === 'usage-unknown-under-cap'));
  assert.equal((await statusReport(state)).stop.kind, 'token_budget_exhausted');
});
test('a crashed in-flight call is attributed to its stage in the unknown-usage stop', async t => {
  let { root, state } = await fixture(t, { maxTokens: 1000 });
  let release;
  const hold = new Promise(r => {
    release = r;
  });
  // The call never returns: the checkpoint written at dispatch is what a crash leaves behind.
  const running = runTask(state, {
    invokeAgent: async () => {
      release();
      await new Promise(() => {});
    },
  });
  await hold;
  const crashed = await loadTask(root);
  void running;
  assert.equal(crashed.usage.unknownCalls, 1);
  await runTask(crashed, {
    invokeAgent: async () => {
      throw Error('must not dispatch');
    },
  });
  assert.match(crashed.stopReason, /usage unavailable for 1 call/i);
  assert.match(crashed.stopReason, /source-review/);
  assert.equal((await statusReport(crashed)).stop.kind, 'usage_unknown_under_cap');
});
test('a provider timeout is a typed event, review-failure kind and stop kind, not only a reason string', async t => {
  const { state } = await fixture(t);
  await runTask(state, {
    invokeAgent: async () => ({
      status: 'blocked',
      providerInvoked: true,
      reason: 'timeout',
      usage: { inputTokens: 3, outputTokens: 0 },
      text: '',
    }),
  });
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /timeout/);
  const timeouts = state.events.filter(e => e.type === 'provider-timeout');
  assert.ok(timeouts.length >= 1);
  assert.equal(timeouts[0].detail.stage, 'source-review');
  assert.equal(typeof timeouts[0].detail.job, 'string');
  assert.equal(timeouts[0].detail.timeoutMs, state.options.timeoutMs);
  assert.ok(state.reviewFailures.length && state.reviewFailures.every(f => f.kind === 'timeout'));
  const report = await statusReport(state);
  assert.equal(report.stop.kind, 'timeout');
  assert.ok(report.stop.jobs.length >= 1);
});
test('a retried job that escalates to the deep tier records the escalation in an event and in the call ledger', async t => {
  const { state } = await fixture(t);
  let first = true;
  // The source scope runs on the standard tier (effort medium); the architecture pass is always deep (effort high).
  await runTask(state, {
    invokeAgent: async o => {
      if (first && o.effort !== 'high') {
        first = false;
        return {
          status: 'blocked',
          providerInvoked: true,
          reason: 'timeout',
          usage: { inputTokens: 1, outputTokens: 0 },
          text: '',
        };
      }
      return review()(o);
    },
  });
  const source = state.callLedger.find(e => e.job === 'source-0');
  assert.ok(source, 'the source scope ran');
  assert.equal(source.route.tier, 'standard');
  assert.equal(source.route.escalatedFrom, undefined, 'a first attempt is not an escalation');
  await runTask(state, { invokeAgent: async o => review()(o) });
  const retried = state.callLedger.filter(e => e.job === 'source-0').at(-1);
  assert.equal(retried.route.tier, 'deep', 'the tier chosen for a retry is unchanged');
  assert.equal(retried.route.effort, 'high');
  assert.equal(retried.route.escalatedFrom, 'standard');
  assert.equal(retried.route.escalation, 'retry');
  const escalated = state.events.filter(e => e.type === 'route-escalated');
  assert.equal(escalated.length, 1);
  assert.deepEqual(
    {
      job: escalated[0].detail.job,
      from: escalated[0].detail.from,
      to: escalated[0].detail.to,
      reason: escalated[0].detail.reason,
    },
    { job: 'source-0', from: 'standard', to: 'deep', reason: 'retry' },
  );
  const architecture = state.callLedger.filter(e => e.job === 'architecture-security');
  assert.ok(
    architecture.every(e => e.route.escalatedFrom === undefined),
    'a job already on the deep tier is not an escalation',
  );
});

test('a recovered timeout stays in history but is not the current stop after a verified resume', async t => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const state = await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, trustChecks: true });
  const check = async ({ command }) => ({
    command,
    status: 'passed',
    exitCode: 0,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output: 'synthetic successful required check',
  });
  // Every call of the first run times out, the in-run retry with a longer limit (call-timeout.mjs) included, so the run stops on it.
  await runTask(state, {
    executeCheck: check,
    invokeAgent: async () => ({
      status: 'blocked',
      providerInvoked: true,
      reason: 'timeout',
      usage: { inputTokens: 1, outputTokens: 0 },
      text: '',
    }),
  });
  assert.equal((await statusReport(state)).stop.kind, 'timeout');
  await runTask(state, { executeCheck: check, invokeAgent: review() });
  const report = await statusReport(state);
  assert.equal(report.status, 'verified');
  assert.equal(report.stop, null, 'the completed run has no active timeout stop');
  assert.ok(
    state.events.some(e => e.type === 'provider-timeout'),
    'historical evidence is retained',
  );
});
