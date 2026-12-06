import test from 'node:test';
import assert from 'node:assert/strict';
import { compareMatchedPair } from '../qa/bench/experiment.mjs';
import { digest } from '../qa/bench/fixture.mjs';
// Pure synthetic report inputs, never persisted or presented as participant evidence.
const pair = {
  id: 'synthetic',
  fixtureId: 'synthetic-clock',
  task: 't',
  taskHash: digest('t'),
  initialRevision: 'initial',
};
const protocolFor = extra => ({
  fixtureId: pair.fixtureId,
  requireTaskPromptEvidence: true,
  requireIndependentFinalGrade: true,
  finalGradePolicy: 'independent-static-visual-v1',
  finalGradeCriteriaHash: 'criteria',
  limits: { maxTokens: 1000, maxAgentCalls: 4, maxMinutes: 5 },
  profile: { model: 'synthetic' },
  taskHash: pair.taskHash,
  initialRevision: pair.initialRevision,
  ...extra,
});
const make = (arm, protocol, overrides = {}) => ({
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
  quality: { qualityPassed: true, resolvedDefects: 1, regressionFailures: [], elapsedMs: 1000 },
  taskPromptEvidence: { verified: true, userTaskHash: pair.taskHash, userTaskBytes: 1, submissions: [{}] },
  usage: { complete: true, processedTokens: 100 },
  auxiliaryModelTokens: 10,
  agentCalls: 2,
  independentFinalGrade: {
    passed: true,
    policy: 'independent-static-visual-v1',
    criteriaHash: 'criteria',
    sourceRevision: 'final',
    usageComplete: true,
    usage: { accountingStatus: 'complete' },
    activeMs: 1000,
  },
  elapsedMs: 10000,
  ...overrides,
});
const compare = overrides => {
  const protocol = protocolFor();
  return compareMatchedPair(pair, make('baseline', protocol), make('harness', protocol, overrides));
};
test('unknown auxiliary tokens leave the registered budget unverified', () => {
  const r = compare({ auxiliaryModelTokens: null });
  assert.equal(r.withinRegisteredBudget, false);
  assert.equal(r.eligibleCompletedPair, false);
});
test('processed plus auxiliary tokens above the registered ceiling are not within budget', () => {
  const r = compare({ usage: { complete: true, processedTokens: 995 } });
  assert.equal(r.withinRegisteredBudget, false);
  assert.equal(r.eligibleCompletedPair, false);
});
test('known usage within every registered limit is eligible', () => {
  const r = compare({});
  assert.equal(r.withinRegisteredBudget, true);
  assert.equal(r.eligibleCompletedPair, true);
});
test('an unsupported baseline mode cannot be compared', () => {
  for (const baselineMode of ['human-feedback', 'typo', null]) {
    const protocol = protocolFor({ baselineMode });
    assert.throws(
      () => compareMatchedPair(pair, make('baseline', protocol), make('harness', protocol)),
      /Unsupported baseline mode/,
    );
  }
});
