import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReview } from '../scripts/chalko/harness.mjs';
import { coversReviewJob } from '../scripts/chalko/evidence.mjs';
const job = {
  id: 'all',
  files: ['app.mjs', 'AGENTS.md', 'TASK.md', 'checks/contract.mjs'],
  criteriaFiles: ['AGENTS.md', 'TASK.md', 'checks/contract.mjs'],
  reviewObjectives: ['source', 'architecture', 'security'],
};
const manifest = { files: job.files, revision: 'current' };
const report = () => ({
  findings: [],
  reviewedFiles: ['app.mjs', 'checks/contract.mjs'],
  reviewedCriteria: ['AGENTS.md', 'TASK.md', 'checks/contract.mjs'],
  reviewedObjectives: ['source', 'architecture', 'security'],
  unreviewed: [],
  coverageLimits: [],
  summary: 'Explicit criteria reads; no duplicate listing.',
});
test('explicit assigned text criteria reads cover parser and completion without inventing file entries', () => {
  const raw = report(),
    text = JSON.stringify(raw),
    parsed = parseReview(text, job, manifest);
  assert.deepEqual(parsed.reviewedFiles, raw.reviewedFiles);
  assert.equal(JSON.stringify(raw), text);
  assert.equal(coversReviewJob(job, { ...parsed, status: 'completed' }), true);
});
test('criteria acknowledgments cannot substitute for executable source or omit a declared text criterion', () => {
  for (const variant of ['app', 'executable', 'text', 'contradiction']) {
    const r = report();
    if (variant === 'app') {
      r.reviewedFiles = r.reviewedFiles.filter(p => p !== 'app.mjs');
      r.reviewedCriteria.push('app.mjs');
    }
    if (variant === 'executable') r.reviewedFiles = r.reviewedFiles.filter(p => p !== 'checks/contract.mjs');
    if (variant === 'text') r.reviewedCriteria = r.reviewedCriteria.filter(p => p !== 'TASK.md');
    if (variant === 'contradiction') r.unreviewed = ['TASK.md: not inspected'];
    assert.throws(() => parseReview(JSON.stringify(r), job, manifest), /coverage/i, variant);
    if (variant !== 'contradiction') assert.equal(coversReviewJob(job, { ...r, status: 'completed' }), false, variant);
  }
});
test('an arbitrary text source cannot be laundered through the criteria list', () => {
  const other = { id: 'text', files: ['notes.md'], criteriaFiles: [] },
    r = { findings: [], reviewedFiles: [], reviewedCriteria: ['notes.md'] };
  assert.throws(() => parseReview(JSON.stringify(r), other, { files: ['notes.md'], revision: 'current' }), /coverage/);
  assert.equal(coversReviewJob(other, { ...r, status: 'completed' }), false);
});

test('review coverage normalizes Windows separators in paths, criteria and findings', () => {
  const file = 'src/app.mjs',
    criterion = 'docs/TASK.md',
    scoped = { id: 'source', files: [file, criterion], criteriaFiles: [criterion] },
    inventory = { files: scoped.files, revision: 'r' };
  const finding = {
    path: 'src\\app.mjs',
    line: 1,
    severity: 'medium',
    title: 'Wrong output',
    expected: 'zero',
    actual: 'one',
    evidence: ['src/app.mjs:1'],
    reproduction: ['Invoke app'],
  };
  const response = { findings: [finding], reviewedFiles: ['src\\app.mjs'], reviewedCriteria: ['docs\\TASK.md'] };
  const parsed = parseReview(JSON.stringify(response), scoped, inventory);
  assert.deepEqual(parsed.reviewedFiles, [file]);
  assert.deepEqual(parsed.reviewedCriteria, [criterion]);
  assert.equal(parsed.findings[0].path, file);
  assert.equal(
    coversReviewJob(scoped, { ...response, status: 'completed' }),
    true,
    'stored coverage uses the same path normalization',
  );
  for (const path of ['src/../src/app.mjs', 'C:\\src\\app.mjs', '//server/src/app.mjs']) {
    assert.throws(
      () => parseReview(JSON.stringify({ ...response, reviewedFiles: [path] }), scoped, inventory),
      /coverage/i,
      path,
    );
  }
});
test('an unreviewed assigned path with a note contradicts claimed coverage', () => {
  for (const limit of [
    'app.mjs (truncated)',
    'checks\\contract.mjs [partial read]',
    '"TASK.md" — not inspected',
    './AGENTS.md: not opened',
  ]) {
    const r = { ...report(), coverageLimits: [limit] };
    assert.throws(() => parseReview(JSON.stringify(r), job, manifest), /coverage/i, limit);
  }
  for (const limit of [
    'app.mjs.backup (not inspected)',
    'checks/contract.mjs.other: omitted',
    'Runtime behavior not exercised',
  ]) {
    assert.doesNotThrow(() => parseReview(JSON.stringify({ ...report(), unreviewed: [limit] }), job, manifest), limit);
  }
});
test('unreviewable file notes like Could not open and structured unreviewedFiles overlap invalidate coverage', () => {
  for (const variant of [
    { coverageLimits: ['Could not open app.mjs due to permissions'] },
    { unreviewed: ['Could not open app.mjs'] },
    { unreviewedFiles: ['app.mjs'] },
    { unreviewedFiles: ['./checks\\contract.mjs'] },
  ]) {
    assert.throws(
      () => parseReview(JSON.stringify({ ...report(), ...variant }), job, manifest),
      /Incomplete source review coverage/,
      JSON.stringify(variant),
    );
  }
});
test('empty or whitespace-only finding evidence and reproduction steps are rejected', () => {
  const baseFinding = {
    title: 'Broken boundary',
    severity: 'high',
    path: 'app.mjs',
    line: 1,
    expected: 'Valid input only',
    actual: 'Blank input accepted',
    reproduction: ['Call handler with blank string'],
    evidence: ['app.mjs:1 lacks trim check'],
  };
  for (const bad of [
    { evidence: [] },
    { evidence: [''] },
    { evidence: ['   \t\n'] },
    { reproduction: [] },
    { reproduction: [''] },
    { reproduction: ['   '] },
  ]) {
    assert.throws(
      () => parseReview(JSON.stringify({ ...report(), findings: [{ ...baseFinding, ...bad }] }), job, manifest),
      /Finding lacks a reproducible location, behavior or evidence/,
      JSON.stringify(bad),
    );
  }
});
