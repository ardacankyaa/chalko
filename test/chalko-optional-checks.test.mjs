import test from 'node:test';
import assert from 'node:assert/strict';
import { hash, verificationGate } from '../scripts/chalko/evidence.mjs';
const revision = 'current';
function state({ optional = false, frontend = false, uiRequired = false } = {}) {
  const checks = [{ id: 'test', command: ['test'], required: !optional }];
  if (frontend) checks.push({ id: 'runtime-ui', command: ['browser'], required: uiRequired });
  const root = process.cwd();
  const evidence = checks
    .filter(c => c.required)
    .map(c => ({
      checkId: c.id,
      command: c.command,
      cwdHash: hash(root),
      status: 'passed',
      exitCode: 0,
      revision,
      endRevision: revision,
      startedAt: '2026-10-23T00:00:00Z',
      finishedAt: '2026-10-23T00:00:01Z',
      log: 'test-log',
    }));
  return {
    revision,
    status: 'verified',
    manifest: { root, files: ['app.mjs'], stack: frontend ? ['Web frontend'] : [], checks },
    evidence,
    findings: [],
    pendingMutation: false,
    reviewJobs: [{ id: 'source', scopeHash: 'scope', files: ['app.mjs'] }],
    reviews: [{ jobId: 'source', scopeHash: 'scope', status: 'completed', reviewedFiles: ['app.mjs'], findings: [] }],
  };
}
test('all-optional declarations cannot verify a scope with no required execution evidence', () => {
  const s = state({ optional: true }),
    result = verificationGate(s, revision);
  assert.equal(s.evidence.length, 0);
  assert.equal(result.status, 'Needs review');
  assert.ok(result.reasons.some(r => /No.*required.*checks/i.test(r)));
});
test('an optional UI declaration cannot substitute for a required runtime criterion', () => {
  const s = state({ frontend: true }),
    result = verificationGate(s, revision);
  assert.equal(s.evidence.length, 1);
  assert.equal(result.status, 'Needs review');
  assert.ok(result.reasons.some(r => /required.*runtime-ui/.test(r)));
});
test('required current UI evidence passes, while a failed or stale required UI check remains incomplete', () => {
  const s = state({ frontend: true, uiRequired: true });
  assert.equal(verificationGate(s, revision).status, 'Verified');
  s.evidence[1].revision = 'old';
  assert.equal(verificationGate(s, revision).status, 'Needs review');
  s.evidence[1].revision = revision;
  s.evidence[1].exitCode = 1;
  assert.equal(verificationGate(s, revision).status, 'Needs review');
});
test('a non-frontend required check passes without turning unrelated optional checks into requirements', () => {
  const s = state();
  s.manifest.checks.push({ id: 'optional-extra', required: false, command: ['extra'] });
  assert.equal(verificationGate(s, revision).status, 'Verified');
});
