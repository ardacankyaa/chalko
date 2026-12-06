import test from 'node:test';
import assert from 'node:assert/strict';
import { createRun, DEFAULT_MODELS } from '../src/engine.mjs';
import { watchRun } from '../src/worker.mjs';
test('persistent worker waits for quota then completes without another human request', async () => {
  let clock = 100000,
    attempts = 0;
  const timestamps = [];
  const state = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'A' }] }, clock);
  await watchRun({
    state,
    config: { models: DEFAULT_MODELS, adapter: {} },
    now: () => clock,
    wait: async ms => {
      clock += ms;
    },
    save: async () => {},
    execute: async (adapter, request) => {
      attempts++;
      timestamps.push(clock);
      if (attempts === 1) return { error: { code: 'quota_exceeded', retryAt: new Date(clock + 60000).toISOString() } };
      return { acceptedRoute: { model: request.route.model, effort: request.route.effort }, findings: [] };
    },
  });
  assert.equal(state.status, 'complete');
  assert.equal(state.cleanPasses, 2);
  assert.equal(timestamps[0], 100000);
  assert.ok(timestamps[1] >= 160000);
});
