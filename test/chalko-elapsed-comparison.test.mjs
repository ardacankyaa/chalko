import test from 'node:test';
import assert from 'node:assert/strict';
import { compareMatchedPair } from '../qa/bench/experiment.mjs';
import { digest } from '../qa/bench/fixture.mjs';
// Pure synthetic report inputs, never persisted or presented as participant evidence.
test('elapsed savings require every interval of both arms to be observed', () => {
  const pair = {
    id: 'synthetic',
    fixtureId: 'synthetic-clock',
    task: 't',
    taskHash: digest('t'),
    initialRevision: 'initial',
  };
  const protocol = {
    fixtureId: pair.fixtureId,
    requireTaskPromptEvidence: true,
    profile: { model: 'synthetic' },
    taskHash: pair.taskHash,
    initialRevision: pair.initialRevision,
  };
  const make = arm => ({
    pairId: pair.id,
    arm,
    protocol,
    protocolHash: digest(protocol),
    fixtureId: pair.fixtureId,
    taskHash: pair.taskHash,
    initialRevision: pair.initialRevision,
    finalRevision: 'final',
    reportedStatus: 'completed',
    reportedGate: { status: 'Verified' },
    quality: { qualityPassed: true, resolvedDefects: 1, regressionFailures: [] },
    taskPromptEvidence: { verified: true, userTaskHash: pair.taskHash, userTaskBytes: 1, submissions: [{}] },
    usage: { complete: true, processedTokens: 10 },
    elapsedMs: arm === 'baseline' ? 10000 : 5000,
  });
  const b = make('baseline'),
    h = make('harness');
  b.timingAccounting = h.timingAccounting = { unobservedIntervals: false };
  assert.equal(compareMatchedPair(pair, b, h).elapsedReduction, 0.5);
  h.timingAccounting = { unobservedIntervals: true };
  const gap = compareMatchedPair(pair, b, h);
  assert.equal(gap.elapsedReduction, null);
  assert.equal(gap.elapsedTimingEvidence.eligible, false);
});
