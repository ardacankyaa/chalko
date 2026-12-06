import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRun,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  recoverRun,
  routeJob,
  pauseRun,
  resumeRun,
  validateState,
  DEFAULT_MODELS,
} from '../src/engine.mjs';
const NOW = Date.parse('2026-10-21T12:00:00Z');
const fixture = () =>
  createRun(
    {
      areas: [
        { id: 'checkout', label: 'Checkout', risk: 'high' },
        { id: 'profile', label: 'Profile' },
      ],
    },
    NOW,
  );
const finding = {
  key: 'double-charge',
  title: 'Double charge',
  severity: 'high',
  expected: 'One charge',
  actual: 'Two charges',
  evidence: ['trace:1'],
  reproduction: ['Click twice'],
};
function finishNext(s, result = { findings: [] }, now = NOW) {
  const j = nextJob(s, now);
  assert.ok(j, 'A job should exist');
  claimJob(s, j.id, now);
  applyResult(s, j.id, result, now);
  return j;
}
test('a finding does not end discovery or start repair early', () => {
  const s = fixture();
  finishNext(s, { findings: [finding] });
  assert.equal(s.findings.length, 1);
  const j = nextJob(s, NOW);
  assert.equal(j.kind, 'scan');
  assert.equal(s.jobs.filter(j => j.kind === 'scan').length, 6);
  assert.equal(s.jobs.filter(j => j.kind === 'repair').length, 0);
});
test('all coverage is scanned before candidates are confirmed', () => {
  const s = fixture();
  finishNext(s, { findings: [finding] });
  for (let i = 0; i < 5; i++) finishNext(s);
  assert.equal(nextJob(s, NOW).kind, 'confirm');
});
test('two entire clean passes are required, not two empty jobs', () => {
  const s = fixture();
  for (let i = 0; i < 6; i++) finishNext(s);
  assert.notEqual(s.status, 'complete');
  for (let i = 0; i < 6; i++) finishNext(s);
  nextJob(s, NOW);
  assert.equal(s.status, 'complete');
  assert.equal(s.cleanPasses, 2);
});
test('quota stops calls until reset and resumes without a new prompt', () => {
  const s = fixture();
  const j = nextJob(s, NOW);
  claimJob(s, j.id, NOW);
  suspendForQuota(s, j.id, { retryAt: new Date(NOW + 60000).toISOString() }, NOW);
  const calls = s.calls;
  assert.equal(nextJob(s, NOW + 59000), null);
  assert.equal(s.calls, calls);
  assert.equal(nextJob(s, NOW + 60000).id, j.id);
  assert.equal(s.status, 'active');
});
test('pause prevents automatic quota recovery', () => {
  const s = fixture();
  const j = nextJob(s, NOW);
  claimJob(s, j.id, NOW);
  suspendForQuota(s, j.id, { retryAt: new Date(NOW + 60000).toISOString() }, NOW);
  pauseRun(s, NOW);
  assert.equal(nextJob(s, NOW + 120000), null);
  resumeRun(s, NOW + 120000);
  assert.ok(nextJob(s, NOW + 120000));
});
test('high-risk work and failed attempts receive stronger routing', () => {
  const simple = routeJob({ kind: 'scan', risk: 'low', attempts: 0 }, DEFAULT_MODELS);
  const risky = routeJob({ kind: 'repair', risk: 'high', attempts: 0 }, DEFAULT_MODELS);
  const retry = routeJob({ kind: 'scan', risk: 'low', attempts: 2 }, DEFAULT_MODELS);
  assert.equal(simple.model, 'fast');
  assert.equal(risky.model, 'deep');
  assert.equal(risky.effort, 'high');
  assert.notEqual(retry.model, 'fast');
});
test('routing does not silently downgrade required reasoning', () => {
  assert.throws(
    () => routeJob({ kind: 'repair', risk: 'high', attempts: 0 }, [DEFAULT_MODELS[0]]),
    /capability|capacity/i,
  );
});
test('missing coverage is reported as blocked and cannot become a clean result', () => {
  const s = fixture();
  finishNext(s, { blocked: true, reason: 'Missing test account' });
  for (let i = 0; i < 5; i++) finishNext(s);
  nextJob(s, NOW);
  assert.equal(s.status, 'partial');
  assert.ok(s.jobs.some(j => j.status === 'blocked'));
});
test('duplicate findings are merged by scope and stable key', () => {
  const s = fixture();
  finishNext(s, { findings: [finding, finding] });
  assert.equal(s.findings.length, 1);
});
test('unverified fixes are never marked resolved', () => {
  const s = fixture();
  finishNext(s, { findings: [finding] });
  for (let i = 0; i < 5; i++) finishNext(s);
  finishNext(s, { confirmed: true });
  finishNext(s, { applied: true });
  assert.notEqual(s.findings[0].status, 'resolved');
  assert.equal(nextJob(s, NOW).kind, 'verify');
  finishNext(s, { passed: true });
  assert.equal(s.findings[0].status, 'resolved');
});
test('interrupted mutations are reconciled instead of blindly repeated', () => {
  const s = fixture();
  finishNext(s, { findings: [finding] });
  for (let i = 0; i < 5; i++) finishNext(s);
  finishNext(s, { confirmed: true });
  const repair = nextJob(s, NOW);
  claimJob(s, repair.id, NOW);
  const restarted = JSON.parse(JSON.stringify(s));
  recoverRun(restarted, NOW);
  const reconciliation = nextJob(restarted, NOW);
  assert.equal(reconciliation.kind, 'reconcile');
  assert.equal(reconciliation.originalJobId, repair.id);
  finishNext(restarted, { applied: true });
  assert.equal(nextJob(restarted, NOW).kind, 'verify');
});
test('zero budget blocks the first external call', () => {
  const s = createRun({ areas: [{ id: 'a', label: 'A' }], policy: { maxCalls: 0 } }, NOW);
  assert.equal(nextJob(s, NOW), null);
  assert.equal(s.status, 'partial');
  assert.equal(s.calls, 0);
});
test('unbounded or malformed imports are rejected', () => {
  assert.throws(() => validateState({ schemaVersion: 999 }), /state|schema/i);
  const s = fixture();
  s.jobs[0].status = 'made-up';
  assert.throws(() => validateState(s), /status/i);
});
test('invalid evidence is rejected before findings enter the ledger', () => {
  const s = fixture();
  const j = nextJob(s, NOW);
  claimJob(s, j.id, NOW);
  assert.throws(
    () => applyResult(s, j.id, { findings: [{ key: 'bad', title: 'Trust me' }] }, NOW),
    /evidence|finding/i,
  );
  assert.equal(s.findings.length, 0);
});
test('createRun and validateState reject invalid run modes instead of defaulting autoRepair on', () => {
  assert.throws(() => createRun({ mode: 'adaptor', areas: [{ id: 'a', label: 'A' }] }, NOW), /Invalid run mode/);
  const s = fixture();
  s.mode = 'adaptor';
  assert.throws(() => validateState(s), /Invalid state\/schema/);
});
test('adapter verify rejects null, empty or whitespace-only evidence without closing the finding', () => {
  const s = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'A' }], policy: { autoRepair: true } }, NOW);
  finishNext(s, { findings: [finding] });
  finishNext(s);
  finishNext(s);
  finishNext(s, { confirmed: true });
  finishNext(s, { applied: true });
  const verify = nextJob(s, NOW);
  assert.equal(verify.kind, 'verify');
  claimJob(s, verify.id, NOW);
  for (const evidence of [undefined, [], [null], [''], ['   '], [123]]) {
    assert.throws(() => applyResult(s, verify.id, { passed: true, evidence }, NOW), /verification evidence/i);
    assert.notEqual(s.findings[0].status, 'resolved');
  }
  applyResult(s, verify.id, { passed: true, evidence: ['payments.test.mjs passed'] }, NOW);
  assert.equal(s.findings[0].status, 'resolved');
});
test('scan blocks cleanly at the 5000 finding limit instead of creating an unloadable checkpoint', () => {
  const areas = Array.from({ length: 17 }, (_, i) => ({ id: 'area-' + i, label: 'Area ' + i }));
  const s = createRun({ areas }, NOW);
  for (let i = 0; i < 51; i++) {
    const j = nextJob(s, NOW);
    assert.ok(j);
    claimJob(s, j.id, NOW);
    const findings = Array.from({ length: 100 }, (_, k) => ({
      ...finding,
      key: 'f-' + i + '-' + k,
      title: 'Finding ' + i + '-' + k,
    }));
    applyResult(s, j.id, { findings }, NOW);
  }
  assert.equal(s.findings.length, 5000);
  const blockedJob = s.jobs.find(j => j.status === 'blocked');
  assert.ok(blockedJob);
  assert.match(blockedJob.reason, /5000/);
  assert.doesNotThrow(() => validateState(s));
  assert.equal(nextJob(s, NOW), null);
  assert.equal(s.status, 'partial');
});
