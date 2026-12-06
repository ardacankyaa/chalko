import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseVisualDiagnosis, visualDiagnosisScope } from '../scripts/chalko/visual-diagnosis.mjs';
const sha = b => createHash('sha256').update(b).digest('hex');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-diagnosis-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const code = '.actions { transform: translateX(-80px); }\n';
  await writeFile(join(root, 'style.css'), code);
  const state = {
    root,
    revision: 'revision',
    manifest: {
      revision: 'revision',
      files: ['style.css'],
      fileHashes: { 'style.css': sha(code) },
      visualReview: { views: ['desktop', 'mobile'] },
      policyHash: 'policy',
    },
  };
  const visual = {
    status: 'findings',
    record: { scopeHash: 'visual-scope', log: '.chalko/logs/visual.json', logHash: 'a'.repeat(64) },
    review: {
      reportHash: 'report',
      findings: ['desktop', 'mobile'].map(imageId => ({
        imageId,
        dimension: 'layout',
        title: imageId + ' overlap',
        severity: 'high',
        expected: 'Separate actions',
        actual: 'Actions overlap',
        reproduction: ['Open ' + imageId + ' view'],
      })),
    },
  };
  const issues = visualDiagnosisScope(state, visual).issues,
    diagnosis = i => ({
      visualFindingId: issues[i].id,
      path: 'style.css',
      line: 1,
      sourceHash: sha(code),
      anchor: code.trim(),
      reason: 'The horizontal transform explains the overlap.',
      reproduction: ['Inspect action row'],
      evidence: ['style.css:1'],
    });
  const options = { state, visual, protectedPaths: [], log: '.chalko/logs/diagnosis.json', logHash: 'b'.repeat(64) };
  return {
    issues,
    diagnosis,
    options,
    data: {
      diagnoses: [diagnosis(0), diagnosis(1)],
      unmapped: [],
      reviewedFiles: ['style.css'],
      reviewedCriteria: [],
      summary: 'Both visual observations investigated.',
    },
  };
}
test('every visual issue is mapped or explicitly retained, including later images after an early diagnosis', async t => {
  const f = await fixture(t),
    result = await parseVisualDiagnosis(JSON.stringify(f.data), f.options);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(
    result.findings.map(v => v.viewId),
    ['desktop', 'mobile'],
  );
  f.data.diagnoses.pop();
  f.data.unmapped = [{ visualFindingId: f.issues[1].id, reason: 'Cannot establish source causality.' }];
  const partial = await parseVisualDiagnosis(JSON.stringify(f.data), f.options);
  assert.equal(partial.findings.length, 1);
  assert.equal(partial.unmapped[0].imageId, 'mobile');
});
test('distinct same-caption visual defects cannot overwrite one another in the finding ledger', async t => {
  const f = await fixture(t),
    a = f.options.visual.review.findings[0];
  f.options.visual.review.findings[1] = {
    ...a,
    actual: 'A different secondary action covers another control',
    expected: 'The second action remains visible',
  };
  const issues = visualDiagnosisScope(f.options.state, f.options.visual).issues;
  f.data.diagnoses[0].visualFindingId = issues[0].id;
  f.data.diagnoses[1].visualFindingId = issues[1].id;
  const parsed = await parseVisualDiagnosis(JSON.stringify(f.data), f.options);
  assert.equal(new Set(parsed.findings.map(v => v.id)).size, 2);
});
test('missing, duplicate or foreign visual issue IDs cannot become completed diagnosis coverage', async t => {
  for (const variant of ['missing', 'duplicate', 'foreign']) {
    const f = await fixture(t);
    if (variant === 'missing') f.data.diagnoses.pop();
    if (variant === 'duplicate') f.data.diagnoses[1] = f.diagnosis(0);
    if (variant === 'foreign') f.data.diagnoses[1].visualFindingId = 'unknown';
    await assert.rejects(
      () => parseVisualDiagnosis(JSON.stringify(f.data), f.options),
      /coverage|duplicate|foreign|ID|do not match the supplied issues/i,
    );
  }
});
test('an uninspected required criterion prevents a diagnosis even with a matching source anchor', async t => {
  const f = await fixture(t);
  await writeFile(join(f.options.state.root, 'TASK.md'), 'Both controls stay separate.');
  f.options.state.manifest.files.push('TASK.md');
  f.options.state.manifest.criteriaFiles = ['TASK.md'];
  await assert.rejects(() => parseVisualDiagnosis(JSON.stringify(f.data), f.options), /criteria|coverage/i);
});

test('host derives a miscounted diagnosis line only from a hash-attested globally unique anchor', async t => {
  const f = await fixture(t),
    code = '/* header */\n/* second line */\n.actions { transform: translateX(-80px); }\n';
  await writeFile(join(f.options.state.root, 'style.css'), code);
  f.options.state.manifest.fileHashes['style.css'] = sha(code);
  f.data.diagnoses.forEach(d => (d.sourceHash = sha(code)));
  const raw = JSON.stringify(f.data);
  const r = await parseVisualDiagnosis(raw, f.options);
  assert.deepEqual(
    r.findings.map(v => v.line),
    [3, 3],
  );
  assert.equal(JSON.stringify(f.data), raw, 'Provider report must stay unchanged');
  for (const finding of r.findings)
    assert.deepEqual(finding.sourceLocation, {
      method: 'unique-anchor',
      reportedLine: 1,
      verifiedLine: 3,
      sourceHash: sha(code),
    });
});
test('miscounted-line resolution rejects unbound, ambiguous, absent and changed-source anchors', async t => {
  for (const variant of ['missing-hash', 'wrong-hash', 'two-lines', 'same-line-twice', 'absent', 'changed-source']) {
    const f = await fixture(t),
      anchor = f.data.diagnoses[0].anchor;
    let code = '/* header */\n/* second line */\n' + anchor + '\n';
    if (variant === 'two-lines') code += anchor + '\n';
    if (variant === 'same-line-twice') code = '/* header */\n' + anchor + ' ' + anchor + '\n';
    await writeFile(join(f.options.state.root, 'style.css'), code);
    f.options.state.manifest.fileHashes['style.css'] = sha(code);
    f.data.diagnoses.forEach(d => {
      d.sourceHash = sha(code);
      if (variant === 'missing-hash') delete d.sourceHash;
      if (variant === 'wrong-hash') d.sourceHash = 'a'.repeat(64);
      if (variant === 'absent') d.anchor = 'an invented anchor';
    });
    if (variant === 'changed-source') await writeFile(join(f.options.state.root, 'style.css'), code + '/* changed */');
    await assert.rejects(
      () => parseVisualDiagnosis(JSON.stringify(f.data), f.options),
      /source|anchor|location|hash|ambiguous/i,
      variant,
    );
  }
});
