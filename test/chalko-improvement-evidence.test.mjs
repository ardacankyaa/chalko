import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveVisualCandidates, visualDiagnosisScope } from '../scripts/chalko/visual-diagnosis.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
const setup = () => {
  const policy = { views: ['desktop'], criteria: 'Synthetic declared scope.' };
  const f = {
    id: 'synthetic-improvement',
    origin: 'visual',
    improvementId: 'proposal',
    improvementKey: 'key',
    improvementCheckId: 'ux-test',
    improvementVerification: { method: 'interaction-test', criterion: 'Removing an item updates the order.' },
    revision: 'old',
    status: 'pending_verification',
    viewId: 'desktop',
    visualPolicyHash: hash(policy),
  };
  const state = { revision: 'new', manifest: { visualReview: policy }, findings: [f] };
  const visual = {
    status: 'passed',
    record: { scopeHash: 'new-capture', log: 'visual.json', logHash: 'a'.repeat(64) },
    review: { opportunities: [] },
    capture: { interactionChecks: [] },
  };
  return { state, visual, f };
};
test('a fresh static pass alone cannot close an interaction-test improvement', () => {
  const { state, visual, f } = setup();
  resolveVisualCandidates(state, visual);
  assert.equal(f.status, 'pending_verification');
});
test('interaction closure requires the exact current-revision successful journey and criterion', () => {
  for (const fault of ['missing', 'failed', 'stale', 'other-criterion', 'other-id', 'valid']) {
    const { state, visual, f } = setup();
    const proof = {
      id: 'ux-test',
      sourceRevision: 'new',
      criterion: f.improvementVerification.criterion,
      passed: true,
      scenarioHash: 'a'.repeat(64),
    };
    if (fault === 'failed') proof.passed = false;
    if (fault === 'stale') proof.sourceRevision = 'old';
    if (fault === 'other-criterion') proof.criterion = 'Something else';
    if (fault === 'other-id') proof.id = 'other';
    if (fault !== 'missing') visual.capture.interactionChecks.push(proof);
    resolveVisualCandidates(state, visual);
    assert.equal(f.status, fault === 'valid' ? 'resolved' : 'pending_verification', fault);
  }
});

test('a clean raw review cannot close a diagnosed visual defect when settled evidence still finds it', () => {
  const { state, visual, f } = setup();
  delete f.improvementId;
  visual.status = 'findings';
  visual.review.rawStatus = 'passed';
  resolveVisualCandidates(state, visual);
  assert.equal(f.status, 'pending_verification');
  assert.equal(f.visualResolvedBy, undefined);
});
test('a changed settled visual issue invalidates its cached source diagnosis', () => {
  const { state, visual } = setup();
  state.manifest.files = ['app.css'];
  visual.status = 'findings';
  visual.review = {
    reportHash: 'same-raw-report',
    findings: [{ imageId: 'desktop', dimension: 'layout', title: 'Old layout defect' }],
  };
  const first = visualDiagnosisScope(state, visual);
  visual.review.findings = [{ imageId: 'desktop', dimension: 'layout', title: 'Different layout defect' }];
  const second = visualDiagnosisScope(state, visual);
  assert.notEqual(first.scopeHash, second.scopeHash);
});

test('a historical visual issue set aside by acceptance or measurement earns no repair credit', () => {
  for (const reason of ['accepted', 'measurement']) {
    const { state, visual, f } = setup();
    delete f.improvementId;
    f.dimension = 'layout';
    visual.review.rawStatus = 'passed';
    visual.review.setAside = [{ imageId: 'desktop', dimension: 'layout', reason }];
    resolveVisualCandidates(state, visual);
    assert.equal(f.status, 'pending_verification');
    assert.equal(f.visualResolvedBy, undefined);
  }
  const { state, visual, f } = setup();
  delete f.improvementId;
  f.dimension = 'layout';
  visual.review.rawStatus = 'passed';
  visual.review.setAside = [{ imageId: 'other-view', dimension: 'layout', reason: 'accepted' }];
  resolveVisualCandidates(state, visual);
  assert.equal(f.status, 'resolved');
});
