import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRun,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  recoverRun,
  pauseRun,
  resumeRun,
} from '../src/engine.mjs';
import { createBridge } from '../scripts/mcp-server.mjs';
const NOW = Date.parse('2026-10-23T00:00:00Z');
const finding = {
  key: 'wrong-value',
  title: 'Wrong value',
  severity: 'high',
  expected: 'Correct value',
  actual: 'Wrong value',
  reproduction: ['Inspect value'],
  evidence: ['fixture:1'],
};
function runToReconciliation() {
  const s = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'Area' }], policy: { autoRepair: true } }, NOW);
  function finish(result) {
    const job = nextJob(s, NOW);
    assert.ok(job);
    claimJob(s, job.id, NOW);
    applyResult(s, job.id, result, NOW);
    return job;
  }
  finish({ findings: [finding, { ...finding, key: 'another-value', title: 'Another wrong value' }] });
  finish({ findings: [] });
  finish({ findings: [] });
  finish({ confirmed: true });
  finish({ confirmed: true });
  const original = nextJob(s, NOW);
  claimJob(s, original.id, NOW);
  suspendForQuota(s, original.id, { retryAt: new Date(NOW + 1000).toISOString() }, NOW);
  const reconcile = nextJob(s, NOW + 1000);
  assert.equal(reconcile.kind, 'reconcile');
  claimJob(s, reconcile.id, NOW + 1000);
  return { s, original, reconcile };
}
test('blocked reconciliation stops before another repair and preserves the uncertain outcome', () => {
  const { s, original, reconcile } = runToReconciliation();
  const calls = s.calls;
  applyResult(s, reconcile.id, { blocked: true, reason: 'Cannot determine whether the write was applied' }, NOW + 1001);
  assert.equal(nextJob(s, NOW + 1002), null);
  assert.equal(s.status, 'awaiting_decision');
  assert.equal(s.reasonKey, 'engine.uncertainRepair');
  assert.equal(original.status, 'uncertain');
  assert.equal(reconcile.status, 'blocked');
  assert.equal(s.findings.find(f => f.id === original.findingId).status, 'needs_decision');
  assert.equal(s.calls, calls);
  assert.ok(s.jobs.some(j => j.kind === 'repair' && j.status === 'pending'));
  const events = s.events.length;
  for (let i = 0; i < 10; i++) assert.equal(nextJob(s, NOW + 2000 + i), null);
  assert.equal(s.events.length, events);
  assert.equal(s.calls, calls);
});
test('legacy active checkpoints with a blocked reconciliation reach an explained terminal state after reload', () => {
  const { s, original, reconcile } = runToReconciliation();
  reconcile.status = 'blocked';
  reconcile.reason = 'Reader unavailable';
  const restored = recoverRun(JSON.parse(JSON.stringify(s)), NOW + 2000),
    calls = restored.calls;
  assert.equal(nextJob(restored, NOW + 2001), null);
  assert.equal(restored.status, 'awaiting_decision');
  assert.equal(restored.jobs.find(j => j.id === original.id).status, 'uncertain');
  assert.equal(restored.calls, calls);
});
test('a late blocked reconciliation report preserves user pause until explicit resume', () => {
  const { s, original, reconcile } = runToReconciliation();
  pauseRun(s, NOW + 1001);
  applyResult(s, reconcile.id, { blocked: true, reason: 'Evidence missing' }, NOW + 1002);
  assert.equal(nextJob(s, NOW + 1003), null);
  assert.equal(s.status, 'paused');
  resumeRun(s, NOW + 1004);
  assert.equal(nextJob(s, NOW + 1005), null);
  assert.equal(s.status, 'awaiting_decision');
  assert.equal(original.status, 'uncertain');
});
test('MCP returns and persists a decision state for a blocked reconciliation instead of an idle active queue', async () => {
  const { s, reconcile } = runToReconciliation();
  let saved;
  const handle = createBridge({
    state: s,
    now: () => NOW + 2000,
    save: async value => {
      saved = JSON.parse(JSON.stringify(value));
    },
  });
  const response = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'report_review_result',
      arguments: { jobId: reconcile.id, result: { blocked: true, reason: 'Missing write evidence' } },
    },
  });
  assert.ok(!response.result.isError);
  assert.equal(JSON.parse(response.result.content[0].text).status, 'awaiting_decision');
  assert.equal(saved.status, 'awaiting_decision');
  const calls = s.calls;
  const claim = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'claim_review_job', arguments: {} },
  });
  assert.equal(JSON.parse(claim.result.content[0].text).job, null);
  assert.equal(s.calls, calls);
});
