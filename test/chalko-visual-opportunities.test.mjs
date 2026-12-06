import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVisualReview } from '../scripts/chalko/visual-review.mjs';
const receipts = [{ id: 'desktop', sha256: 'a'.repeat(64), width: 640, height: 360, bytes: 100 }];
const base = () => ({
  reviewedImages: ['desktop'],
  assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
    imageId: 'desktop',
    dimension,
    status: 'pass',
    observation: 'Declared static criterion is satisfied.',
  })),
  findings: [],
  summary: 'Static criteria and improvement possibilities inspected.',
  limits: ['Live usability is not established.'],
});
const improvement = () => ({
  imageId: 'desktop',
  area: 'feedback',
  priority: 'medium',
  title: 'Explain the next step',
  observation: 'The visible status label does not explain what the user can do next.',
  userImpact: 'A clearer next step may reduce uncertainty; this is a hypothesis.',
  proposal: 'Add a concise next-action explanation near the status.',
  verification: {
    method: 'interaction-test',
    criterion: 'The declared next action is visible and operable in the relevant state.',
  },
  tradeoff: 'Adds explanatory text and must remain readable on small screens.',
});
const complete = () => ({
  ...base(),
  improvementReviews: [
    {
      imageId: 'desktop',
      status: 'reviewed',
      observation: 'Visible task clarity, feedback, navigation and consistency were considered.',
    },
  ],
  opportunities: [improvement()],
});
test('evidence-backed UI/UX opportunities remain proposed work instead of being counted as defects or completed repairs', () => {
  const result = parseVisualReview(JSON.stringify(complete()), receipts, { requireImprovementReview: true });
  assert.equal(result.status, 'passed');
  assert.equal(result.findings.length, 0);
  assert.equal(result.improvementReview.status, 'complete');
  assert.equal(result.opportunities.length, 1);
  const o = result.opportunities[0];
  assert.equal(o.status, 'proposed');
  assert.equal(o.imageHash, 'a'.repeat(64));
  assert.equal(o.verification.method, 'interaction-test');
  assert.equal(o.evidenceMethod, 'static-model-observation');
  assert.equal(o.verifiedBenefit, false);
});
test('legacy clean pixels cannot imply completed UI/UX improvement inspection under the new requirement', () => {
  const strict = parseVisualReview(JSON.stringify(base()), receipts, { requireImprovementReview: true });
  assert.equal(strict.status, 'incomplete');
  assert.equal(strict.improvementReview.status, 'incomplete');
  assert.deepEqual(strict.improvementReview.unreviewedImages, ['desktop']);
  const historical = parseVisualReview(JSON.stringify(base()), receipts);
  assert.equal(historical.status, 'passed');
  assert.equal(historical.improvementReview.status, 'not_requested');
});
test('unreviewed improvement coverage stays incomplete and duplicate or foreign view reviews are rejected', () => {
  let data = complete();
  data.improvementReviews[0].status = 'unreviewed';
  data.opportunities = [];
  const r = parseVisualReview(JSON.stringify(data), receipts, { requireImprovementReview: true });
  assert.equal(r.status, 'incomplete');
  data = complete();
  data.improvementReviews.push({ ...data.improvementReviews[0] });
  assert.throws(
    () => parseVisualReview(JSON.stringify(data), receipts, { requireImprovementReview: true }),
    /duplicate|coverage/i,
  );
  data = complete();
  data.improvementReviews[0].imageId = 'foreign';
  assert.throws(
    () => parseVisualReview(JSON.stringify(data), receipts, { requireImprovementReview: true }),
    /review|image|coverage/i,
  );
});
test('unsupported, vague or unanchored suggestions cannot become accepted improvement records', () => {
  for (const variant of ['foreign', 'empty-observation', 'no-verification', 'invented-method', 'unreviewed']) {
    const data = complete();
    if (variant === 'foreign') data.opportunities[0].imageId = 'other';
    if (variant === 'empty-observation') data.opportunities[0].observation = '';
    if (variant === 'no-verification') delete data.opportunities[0].verification;
    if (variant === 'invented-method') data.opportunities[0].verification.method = 'proven-by-model';
    if (variant === 'unreviewed') data.improvementReviews[0].status = 'unreviewed';
    assert.throws(
      () => parseVisualReview(JSON.stringify(data), receipts, { requireImprovementReview: true }),
      /opportun|improvement|verification/i,
    );
  }
});
test('duplicate suggestions cannot inflate the improvement backlog', () => {
  const data = complete();
  data.opportunities.push({ ...data.opportunities[0] });
  assert.throws(
    () => parseVisualReview(JSON.stringify(data), receipts, { requireImprovementReview: true }),
    /duplicate/i,
  );
});
test('improvement IDs survive unchanged reviews and summaries do not certify live usability or benefit', () => {
  const a = parseVisualReview(JSON.stringify(complete()), receipts, { requireImprovementReview: true }),
    b = parseVisualReview(JSON.stringify(complete()), receipts, { requireImprovementReview: true });
  assert.equal(a.opportunities[0].id, b.opportunities[0].id);
  assert.equal(a.improvementReview.liveInteraction, 'unreviewed');
  assert.equal(a.improvementReview.userStudy, 'unreviewed');
});
