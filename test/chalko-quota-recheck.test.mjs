import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  loadTask,
  runTask,
  saveTask,
  statusReport,
  QUOTA_RECHECK_MS,
  QUOTA_RECHECK_EXHAUSTED,
} from '../scripts/chalko/harness.mjs';
import { selectProviderQuota } from '../scripts/chalko/quota-profile.mjs';
// A quota rejection without a reset time (Claude, some Codex responses) must not get an invented "now + 60 s" reset: every resume would
// retry each minute and spend the call budget. Synthetic fixtures only; the provider is faked.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-quota-recheck-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  return { root, state: await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, maxAgentCalls: 20 }) };
}
const quota =
  (extra = {}) =>
  async () => ({
    status: 'quota',
    reason: 'usage_limit_reached',
    providerInvoked: true,
    text: '',
    usage: null,
    sessionId: null,
    ...extra,
  });
const review = async o => {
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
const elapse = async (root, state) => {
  state.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(state);
  return loadTask(root);
};
test('a quota without a reset time schedules bounded access checks, never a reset, and stops for a person after the last one', async t => {
  let { root, state } = await fixture(t),
    dispatches = 0;
  const invokeAgent = async o => {
    dispatches++;
    return quota()(o);
  };
  for (const [index, delay] of QUOTA_RECHECK_MS.entries()) {
    const before = Date.now();
    await runTask(state, { invokeAgent });
    state = await loadTask(root);
    assert.equal(state.status, 'waiting_limit');
    assert.equal(state.retryAtSource, 'recheck', 'the wake time is an access check, not a provider reset');
    assert.equal(state.quotaRechecks, index + 1);
    const wake = Date.parse(state.retryAt);
    assert.ok(wake >= before + delay && wake <= Date.now() + delay, 'check ' + (index + 1) + ' waits ' + delay + ' ms');
    await runTask(state, { invokeAgent });
    assert.equal(dispatches, index + 1, 'nothing is dispatched before the access check is due');
    state = await elapse(root, state);
  }
  await runTask(state, { invokeAgent });
  state = await loadTask(root);
  assert.equal(dispatches, QUOTA_RECHECK_MS.length + 1, 'four dispatches in total, not one a minute');
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, new RegExp(QUOTA_RECHECK_EXHAUSTED));
  assert.equal(state.retryAt, undefined);
  assert.equal(state.resumeAfterQuota, undefined);
  assert.ok(state.events.some(e => e.type === 'quota-access-check-due'));
  assert.ok(!state.events.some(e => e.type === 'quota-wait-elapsed'), 'an elapsed check is not reported as a reset');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});
test('a provider reset time is kept as a reset, and a completed call after an access check clears the count', async t => {
  let { root, state } = await fixture(t);
  const reset = new Date(Date.now() + 30 * 60000).toISOString();
  await runTask(state, { invokeAgent: quota({ retryAt: reset }) });
  state = await loadTask(root);
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.retryAt, reset);
  assert.equal(state.retryAtSource, 'provider');
  assert.equal(state.quotaRechecks, undefined);
  state = await elapse(root, state);
  assert.ok(!state.events.some(e => e.type === 'quota-access-check-due'));
  let calls = 0;
  await runTask(state, { invokeAgent: async o => (++calls === 1 ? quota()(o) : review(o)) });
  state = await loadTask(root);
  assert.equal(state.retryAtSource, 'recheck');
  assert.equal(state.quotaRechecks, 1);
  state = await elapse(root, state);
  await runTask(state, { invokeAgent: review });
  state = await loadTask(root);
  assert.equal(state.quotaRechecks, undefined, 'the access check succeeded');
  assert.equal(state.retryAtSource, undefined);
  assert.notEqual(state.status, 'waiting_limit');
  assert.ok(
    state.reviews.some(r => r.status === 'completed'),
    'the review ran after the check',
  );
  assert.doesNotMatch((await statusReport(state)).gate.reasons.join('; '), /quota|unreviewed/i);
});
test("switching providers keeps each provider's access-check state", async t => {
  let { root, state } = await fixture(t);
  await runTask(state, { invokeAgent: quota() });
  state = await loadTask(root);
  assert.equal(state.retryAtSource, 'recheck');
  const checkAt = state.retryAt;
  state.options.adapter = 'claude';
  selectProviderQuota(state, 'codex');
  assert.equal(state.retryAt, undefined);
  assert.equal(state.retryAtSource, undefined);
  assert.equal(state.quotaRechecks, undefined);
  assert.deepEqual(
    { source: state.providerQuotaWaits.codex.source, rechecks: state.providerQuotaWaits.codex.rechecks },
    { source: 'recheck', rechecks: 1 },
  );
  state.options.adapter = 'codex';
  selectProviderQuota(state, 'claude');
  assert.equal(state.retryAt, checkAt);
  assert.equal(state.retryAtSource, 'recheck');
  assert.equal(state.quotaRechecks, 1);
  await saveTask(state);
  await loadTask(root);
});
