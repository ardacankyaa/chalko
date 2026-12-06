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
  readTaskSnapshot,
  QUOTA_RECHECK_MS,
  QUOTA_RECHECK_EXHAUSTED,
} from '../scripts/chalko/harness.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
// A provider reset time that is already past is no reset. It is treated as a quota without a reset time (bounded
// access checks), so neither a resume nor the supervisor can loop on it. Synthetic fixtures only; the provider is faked.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-stale-reset-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  return { root, state: await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, maxAgentCalls: 20 }) };
}
const staleQuota = async () => ({
  status: 'quota',
  providerInvoked: true,
  reason: 'usage_limit_reached',
  retryAt: new Date(Date.now() - 60000).toISOString(),
  usage: { inputTokens: 1, outputTokens: 0 },
  text: '',
});
const elapse = async (root, state) => {
  state.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(state);
  return loadTask(root);
};

test('a past provider reset time schedules a bounded access check instead of an immediate resume', async t => {
  let { root, state } = await fixture(t),
    dispatches = 0;
  const invokeAgent = async o => {
    dispatches++;
    return staleQuota(o);
  };
  for (const [index, delay] of QUOTA_RECHECK_MS.entries()) {
    const before = Date.now();
    await runTask(state, { invokeAgent });
    state = await loadTask(root);
    assert.equal(state.status, 'waiting_limit');
    assert.equal(state.retryAtSource, 'recheck', 'a past reset is not recorded as a provider reset');
    assert.equal(state.quotaRechecks, index + 1);
    assert.ok(Date.parse(state.retryAt) >= before + delay, 'the wake time is the access check, in the future');
    await runTask(state, { invokeAgent });
    assert.equal(dispatches, index + 1, 'nothing is dispatched before the access check is due');
    state = await elapse(root, state);
  }
  await runTask(state, { invokeAgent });
  state = await loadTask(root);
  assert.equal(dispatches, QUOTA_RECHECK_MS.length + 1);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, new RegExp(QUOTA_RECHECK_EXHAUSTED));
  const stale = state.events.filter(e => e.type === 'quota-reset-stale');
  assert.ok(stale.length >= 1);
  assert.ok(Date.parse(stale[0].detail.providerRetryAt) < Date.parse(stale[0].at));
  assert.ok(
    !state.events.some(e => e.type === 'quota-wait-elapsed'),
    'a past reset never counts as an elapsed provider wait',
  );
});
test('the supervisor cannot loop on a past provider reset time', async t => {
  const { root } = await fixture(t);
  let dispatches = 0,
    invocations = 0,
    time = Date.now();
  const waits = [];
  const result = await runSupervisor(root, {
    now: () => time,
    sleep: async ms => {
      time += ms * 2000;
    },
    invoke: async () => {
      invocations++;
      if (invocations > 30) throw Error('supervisor loop');
      let state = await loadTask(root);
      // The supervisor waited until the saved wake time; the fake clock got there, so the checkpoint's wait is over in real time too.
      if (state.retryAt) {
        waits.push(state.retryAtSource);
        state.retryAt = new Date(Date.now() - 1000).toISOString();
        await saveTask(state);
        state = await loadTask(root);
      }
      await runTask(state, {
        invokeAgent: async o => {
          dispatches++;
          return staleQuota(o);
        },
      });
      return { code: 2 };
    },
  });
  assert.equal(
    dispatches,
    QUOTA_RECHECK_MS.length + 1,
    'one dispatch per bounded access check, not one per supervisor loop',
  );
  assert.deepEqual(
    waits,
    QUOTA_RECHECK_MS.map(() => 'recheck'),
  );
  assert.equal(result.phase, 'blocked');
  assert.match(result.reason, new RegExp(QUOTA_RECHECK_EXHAUSTED));
  assert.equal((await readTaskSnapshot(root)).calls, QUOTA_RECHECK_MS.length + 1);
});
