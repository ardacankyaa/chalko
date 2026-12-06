import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReview } from '../scripts/chalko/harness.mjs';
import { inspectRepository, lineCount } from '../scripts/chalko/repository.mjs';
// A reviewer can describe a real defect with an invented line number; repairs, acceptance and the gate's pre-existing rule key on path:line.
const job = { id: 'source-0', kind: 'source', files: ['app.mjs', 'empty.mjs'], criteriaFiles: [] };
const finding = (path, line) => ({
  title: 'Wrong total',
  severity: 'high',
  path,
  line,
  expected: '3',
  actual: '2',
  reproduction: ['run app'],
  evidence: [path + ':' + line],
});
const text = f => JSON.stringify({ findings: [f], reviewedFiles: ['app.mjs', 'empty.mjs'], summary: 's' });
test('line counts follow editor numbering', () => {
  assert.equal(lineCount(Buffer.from('')), 0);
  assert.equal(lineCount(Buffer.from('a')), 1);
  assert.equal(lineCount(Buffer.from('a\n')), 1);
  assert.equal(lineCount(Buffer.from('a\nb')), 2);
  assert.equal(lineCount(Buffer.from('a\r\nb\r\n')), 2);
});
test('a finding past the end of its file rejects the review; lines inside the file and line 1 of an empty file stay valid', () => {
  const manifest = { files: job.files, revision: 'r', fileLineCounts: { 'app.mjs': 3, 'empty.mjs': 0 } };
  assert.equal(parseReview(text(finding('app.mjs', 3)), job, manifest).findings[0].line, 3);
  assert.equal(parseReview(text(finding('empty.mjs', 1)), job, manifest).findings.length, 1);
  assert.throws(
    () => parseReview(text(finding('app.mjs', 4)), job, manifest),
    /line 4 is past the end of app\.mjs \(3 lines\)/,
  );
  assert.throws(() => parseReview(text(finding('empty.mjs', 2)), job, manifest), /past the end/);
  assert.equal(
    parseReview(text(finding('app.mjs', 40)), job, { files: job.files, revision: 'r' }).findings.length,
    1,
    'a checkpoint from before line counts keeps the old rule',
  );
  assert.equal(
    parseReview(text(finding('app.mjs', 40)), job, manifest, { checkLines: false }).findings.length,
    1,
    're-reading a saved review for its verdicts',
  );
});
test("the repository inventory records each file's line count", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-lines-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const a=1;\nexport const b=2;\nexport const c=3;\n');
  await writeFile(join(root, 'one.mjs'), 'export const d=4;');
  const manifest = await inspectRepository(root);
  assert.deepEqual(manifest.fileLineCounts, { 'app.mjs': 3, 'one.mjs': 1 });
});
