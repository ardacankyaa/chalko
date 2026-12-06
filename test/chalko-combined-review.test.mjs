import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, buildReviewJobs } from '../scripts/chalko/harness.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-combined-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const value=1;');
  return root;
}
test('small combined strategy keeps every source and explicit architecture/security objectives in one scope', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  assert.equal(s.reviewJobs.length, 1);
  const job = s.reviewJobs[0];
  assert.deepEqual([...job.files].sort(), [...s.manifest.files].sort());
  assert.deepEqual(job.reviewObjectives, ['source', 'architecture', 'security']);
  let calls = 0;
  await runTask(s, {
    invokeAgent: async o => {
      calls++;
      assert.deepEqual(o.reviewObjectives, ['source', 'architecture', 'security']);
      assert.match(o.prompt, /cross-module/);
      return {
        status: 'completed',
        text: JSON.stringify({ findings: [], reviewedFiles: job.files, reviewedObjectives: job.reviewObjectives }),
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  });
  assert.equal(s.status, 'verified');
  assert.equal(calls, 1);
});
test('combined review missing architecture/security attestation cannot pass on file coverage alone', async t => {
  for (const reviewedObjectives of [undefined, ['source'], ['source', 'architecture']]) {
    const root = await fixture(t),
      s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
    await runTask(s, {
      invokeAgent: async o => ({
        status: 'completed',
        text: JSON.stringify({
          findings: [],
          reviewedObjectives,
          reviewedFiles: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        }),
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    });
    assert.equal(s.status, 'blocked', 'Missing or partial objective coverage must not be inferred as complete');
  }
});
test('large or unknown-size repositories retain independent architecture review; default is unchanged', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'large.js'), 'a'.repeat(20000));
  const manifest = await inspectRepository(root);
  assert.equal(buildReviewJobs(manifest, '', { strategy: 'combined-small' }).at(-1).kind, 'architecture');
  assert.equal(
    buildReviewJobs({ ...manifest, fileSizes: undefined }, '', { strategy: 'combined-small' }).at(-1).kind,
    'architecture',
  );
  assert.equal((await createTask(root, 'audit', { adapter: 'codex' })).options.reviewStrategy, 'independent');
});

test('a measured 14-file 10KB project fits the opt-in combined scope with all objectives retained', async t => {
  const root = await fixture(t);
  for (let i = 0; i < 12; i++)
    await writeFile(join(root, 'module-' + i + '.mjs'), 'export const value=1; // ' + 'x'.repeat(800));
  const s = await createTask(root, 'audit', {
    adapter: 'codex',
    reviewStrategy: 'combined-small',
    trustChecks: true,
    concurrency: 1,
  });
  assert.equal(s.manifest.files.length, 14);
  const size = Object.values(s.manifest.fileSizes).reduce((n, v) => n + v, 0);
  assert.ok(size > 8192 && size <= 16384);
  assert.equal(s.reviewJobs.length, 1);
  const job = s.reviewJobs[0];
  assert.equal(job.kind, 'comprehensive');
  assert.deepEqual([...job.files].sort(), [...s.manifest.files].sort());
  assert.deepEqual(job.reviewObjectives, ['source', 'architecture', 'security']);
  let calls = 0;
  await runTask(s, {
    invokeAgent: async o => {
      calls++;
      assert.match(o.prompt, /not independent reviewer agreement/);
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({ findings: [], reviewedFiles: job.files, reviewedObjectives: job.reviewObjectives }),
      };
    },
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(calls, 1);
  assert.ok(
    buildReviewJobs(s.manifest).some(j => j.kind === 'architecture'),
    'Default independent review must remain available',
  );
});
test('combined-small rejects projects beyond the explicit file-count bound', () => {
  const files = Array.from({ length: 25 }, (_, i) => 'src/m' + i + '.js'),
    manifest = {
      files,
      fileHashes: Object.fromEntries(files.map(p => [p, p])),
      fileSizes: Object.fromEntries(files.map(p => [p, 1])),
      stack: [],
      checks: [],
      revision: 'r',
      policyHash: 'p',
    };
  assert.ok(buildReviewJobs(manifest, '', { strategy: 'combined-small' }).some(j => j.kind === 'architecture'));
});
