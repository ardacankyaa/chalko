import test from 'node:test';
import assert from 'node:assert/strict';
import { createRun, nextJob, claimJob, applyResult, suspendForQuota, DEFAULT_MODELS } from '../src/engine.mjs';
import { runSteps } from '../scripts/runner.mjs';
import { createBridge } from '../scripts/mcp-server.mjs';
test('adapter cannot silently ignore model and reasoning selection', async () => {
  const state = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'A' }] });
  await runSteps({ state, config: { models: DEFAULT_MODELS, adapter: {} }, execute: async () => ({ findings: [] }) });
  assert.equal(state.status, 'awaiting_decision');
  assert.match(state.reason, /acknowledge/);
  assert.equal(state.jobs[0].status, 'pending');
});
test('live review defaults do not grant repair authority', () => {
  const state = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'A' }] });
  const result = {
    key: 'broken',
    title: 'Broken',
    severity: 'low',
    expected: 'Works',
    actual: 'Fails',
    evidence: ['trace'],
    reproduction: ['Open'],
  };
  for (let i = 0; i < 3; i++) {
    const job = nextJob(state);
    claimJob(state, job.id);
    applyResult(state, job.id, { findings: i === 0 ? [result] : [] });
  }
  const confirmation = nextJob(state);
  assert.equal(confirmation.kind, 'confirm');
  claimJob(state, confirmation.id);
  applyResult(state, confirmation.id, { confirmed: true });
  assert.equal(nextJob(state), null);
  assert.equal(state.status, 'awaiting_decision');
  assert.ok(!state.jobs.some(j => j.kind === 'repair'));
});
test('MCP does not offer an in-flight task after user pause', async () => {
  const state = createRun();
  const bridge = createBridge({ state });
  const call = (id, name, args = {}) => bridge({ id, method: 'tools/call', params: { name, arguments: args } });
  await call(1, 'claim_review_job');
  await call(2, 'set_review_paused', { paused: true });
  const reply = JSON.parse((await call(3, 'claim_review_job')).result.content[0].text);
  assert.equal(reply.job, null);
  assert.equal(reply.status, 'paused');
  assert.equal(state.calls, 1);
});
test('provider-declared reset is never shortened into a premature retry', () => {
  const state = createRun();
  const now = 100000;
  const job = nextJob(state, now);
  claimJob(state, job.id, now);
  const reset = now + 10 * 86400000;
  suspendForQuota(state, job.id, { retryAt: new Date(reset).toISOString() }, now);
  assert.equal(Date.parse(state.retryAt), reset);
  assert.equal(nextJob(state, reset - 1), null);
});
