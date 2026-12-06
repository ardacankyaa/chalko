import test from 'node:test';
import assert from 'node:assert/strict';
import { recordFinding, recordOperatorAction, taskMetrics } from '../scripts/chalko/metrics.mjs';
test('resolution rate requires explicitly current verified finding IDs, not a resolved label', () => {
  const state = {
    findings: [
      { id: 'a', status: 'resolved' },
      { id: 'b', status: 'open' },
    ],
    repairs: [],
    usage: { totalBudgetTokens: 100, unknownCalls: 0 },
  };
  assert.equal(taskMetrics(state).verifiedResolutionRate, 0);
  assert.equal(taskMetrics(state, { verifiedFindingIds: ['a'] }).verifiedResolutionRate, 0.5);
  assert.equal(taskMetrics(state, { verifiedFindingIds: ['b'] }).verifiedResolvedFindings, 0);
  state.findings = [];
  assert.equal(taskMetrics(state).verifiedResolutionRate, null);
});
test('stable finding IDs count a recurrence once when a resolved finding reopens', () => {
  const state = { findings: [], repairs: [] };
  recordFinding(state, { id: 'a', status: 'open' });
  recordFinding(state, { id: 'a', status: 'open' });
  recordFinding(state, { id: 'a', status: 'resolved' });
  recordFinding(state, { id: 'a', status: 'open' });
  recordFinding(state, { id: 'a', status: 'open' });
  assert.equal(taskMetrics(state).recordedRegressions, 1);
  assert.equal(state.findings.length, 1);
});
test('no-change repairs and explicit operator actions are measured without inventing wasted work', () => {
  const state = {
    findings: [],
    repairs: [
      { revision: 'a', endRevision: 'a' },
      { revision: 'a', endRevision: 'b' },
    ],
    usage: { unknownCalls: 1, totalBudgetTokens: 100 },
  };
  recordOperatorAction(state, 'pause');
  recordOperatorAction(state, 'reconcile');
  const metrics = taskMetrics(state);
  assert.equal(metrics.noChangeRepairBatches, 1);
  assert.equal(metrics.operatorActions, 2);
  assert.equal(metrics.unnecessaryIterations, null);
  assert.equal(metrics.tokensPerVerifiedResolution, null);
});
