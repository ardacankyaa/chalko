import test from 'node:test';
import assert from 'node:assert/strict';
import { hash, verificationGate, REGRESSION_EVIDENCE_VERSION } from '../scripts/chalko/evidence.mjs';
const base = () => ({
  revision: 'new',
  manifest: { files: ['app.mjs'], stack: [], checks: [{ id: 'test' }] },
  evidence: [
    {
      checkId: 'test',
      status: 'passed',
      exitCode: 0,
      revision: 'old',
      endRevision: 'old',
      command: ['node', '--test'],
      startedAt: '2026-10-21T00:00:00Z',
      finishedAt: '2026-10-21T00:00:01Z',
      log: 'logs/test.json',
    },
  ],
  findings: [],
  reviews: [],
  reviewJobs: [],
});
test('a passing test from before the final code change cannot verify completion', () => {
  const result = verificationGate(base(), 'new');
  assert.equal(result.status, 'Needs review');
  assert.ok(result.reasons.some(r => r.includes('stale')));
});
test('an unreviewed source area cannot be called clean', () => {
  const s = base();
  s.evidence[0].revision = 'new';
  s.evidence[0].endRevision = 'new';
  s.reviewJobs = [{ id: 'backend', scopeHash: 'scope' }];
  assert.equal(verificationGate(s, 'new').status, 'Needs review');
});
test('failed commands, missing checks and unresolved findings remain explicit', () => {
  const s = base();
  s.evidence = [];
  s.findings = [{ status: 'open' }];
  assert.equal(verificationGate(s, 'new').status, 'Needs review');
});

test('persisted gate regression evidence must match the final source revision', () => {
  const state = base();
  state.manifest.checks[0].command = ['node', '--test'];
  state.manifest.checks[0].cwd = process.cwd();
  state.evidence[0].cwdHash = hash(process.cwd());
  state.evidence[0].revision = 'new';
  state.evidence[0].endRevision = 'new';
  state.reviewJobs = [{ id: 'source', files: ['app.mjs'], scopeHash: 'scope' }];
  state.reviews = [{ jobId: 'source', scopeHash: 'scope', status: 'completed', reviewedFiles: ['app.mjs'] }];
  state.origin = 'gate';
  state.gateRequirements = { regressionTests: true };
  assert.equal(verificationGate(state, 'new').status, 'Needs review');
  for (const evidence of [
    { status: 'missing', revision: 'new' },
    { status: 'unknown', revision: 'new' },
    { status: 'covered', revision: 'old' },
  ]) {
    state.gateRegression = evidence;
    assert.equal(verificationGate(state, 'new').status, 'Needs review');
  }
  state.gateRegression = { status: 'covered', revision: 'new' };
  assert.equal(verificationGate(state, 'new').status, 'Needs review');
  state.gateRegression.version = REGRESSION_EVIDENCE_VERSION;
  assert.equal(verificationGate(state, 'new').status, 'Verified');
  for (const status of ['paused', 'waiting_limit']) {
    state.status = status;
    assert.notEqual(verificationGate(state, 'new').status, 'Verified');
  }
  state.status = 'verified';
  state.resumeAfterQuota = true;
  assert.notEqual(verificationGate(state, 'new').status, 'Verified');
  state.resumeAfterQuota = false;
  state.gateRequirements.regressionTests = false;
  delete state.gateRegression;
  assert.equal(verificationGate(state, 'new').status, 'Verified');
});
