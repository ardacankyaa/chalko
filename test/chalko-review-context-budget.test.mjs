import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { readScopeContext } from '../scripts/chalko/context.mjs';
import { buildReviewJobs } from '../scripts/chalko/harness.mjs';
test('source review batches fit serialized inline context without losing or duplicating assigned files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-review-byte-budget-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  const quoted = '// ' + String.fromCharCode(34, 92).repeat(3000) + '\n';
  for (let i = 0; i < 14; i++) await writeFile(join(root, 'src', 'module-' + i + '.js'), quoted);
  const manifest = await inspectRepository(root),
    jobs = buildReviewJobs(manifest).filter(j => j.kind === 'source');
  assert.deepEqual(jobs.flatMap(j => j.files).sort(), manifest.files);
  assert.equal(new Set(jobs.flatMap(j => j.files)).size, manifest.files.length);
  for (const job of jobs) {
    assert.ok(job.files.length <= 12);
    const context = await readScopeContext({ root, manifest }, job);
    assert.deepEqual(context.omitted, [], 'a count-only batch omitted source that fits individually');
    assert.ok(Buffer.byteLength(JSON.stringify(context.files)) <= job.contextBytes);
  }
  await writeFile(join(root, 'src/00-oversized.js'), '// ' + 'x'.repeat(100000) + '\n');
  const large = await inspectRepository(root),
    updated = buildReviewJobs(large).filter(j => j.kind === 'source'),
    single = updated.find(j => j.files.includes('src/00-oversized.js'));
  assert.deepEqual(single.files, ['src/00-oversized.js']);
  assert.deepEqual((await readScopeContext({ root, manifest: large }, single)).omitted, ['src/00-oversized.js']);
  assert.deepEqual(updated.flatMap(j => j.files).sort(), large.files);
});
