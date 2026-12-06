import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreReview } from '../qa/fixtures/efficiency-scoring.mjs';
test('benchmark scoring rejects file-name-only or unrelated findings', () => {
  const paths = ['src/cart.mjs', 'src/auth.mjs', 'src/paths.mjs'];
  const review = {
    reviewedFiles: paths,
    findings: paths.map(path => ({
      path,
      line: 1,
      expected: 'Works',
      actual: 'Broken',
      reproduction: ['Read file'],
      evidence: ['Line 1'],
    })),
  };
  assert.equal(scoreReview(review).knownDefectsFound, 0);
  assert.equal(scoreReview(review).qualityPassed, false);
  review.findings = [];
  assert.equal(scoreReview(review).qualityPassed, false);
});
test('benchmark scoring requires all seeded contracts, actual coverage and structured evidence', () => {
  const review = {
    reviewedFiles: ['src/cart.mjs', 'src/auth.mjs', 'src/paths.mjs'],
    findings: [
      { path: 'src/cart.mjs', expected: 'Sum price * quantity', actual: 'Adds only price' },
      { path: 'src/auth.mjs', expected: 'Check ownerId', actual: 'Allows any truthy user' },
      { path: 'src/paths.mjs', expected: 'Accept descendants', actual: 'Accepts a sibling prefix' },
    ].map(f => ({
      ...f,
      line: 1,
      reproduction: ['Call the exported function with the counterexample'],
      evidence: ['Implementation at line 1'],
    })),
  };
  assert.equal(scoreReview(review).qualityPassed, true);
  review.unreviewed = ['src/auth.mjs'];
  assert.equal(scoreReview(review).qualityPassed, false);
  delete review.unreviewed;
  review.findings[0].evidence = [];
  assert.equal(scoreReview(review).qualityPassed, false);
});
