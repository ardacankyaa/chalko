import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { prepareReview } from '../scripts/chalko/review-context.mjs';
import { readReviewCriteria } from '../scripts/chalko/context.mjs';
import { buildReviewPrompt } from '../scripts/chalko/prompts.mjs';
const metadata = p => JSON.parse(p.split('Harness check registration: ')[1].split('\n')[0]);
test('every source-review transport receives host-discovered additive tests without claiming they executed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-review-registration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks/added'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
  );
  await writeFile(join(root, 'checks/public.mjs'), 'console.log("public")');
  await writeFile(join(root, 'checks/added/acceptance.test.mjs'), 'console.log("added")');
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  for (const reviewContext of ['tools', 'inline-small']) {
    const s = await createTask(root, 'audit', {
      adapter: 'claude',
      reviewContext,
      reviewStrategy: 'combined-small',
      trustChecks: true,
    });
    const r = await prepareReview(s, s.reviewJobs[0], 'policy', await readReviewCriteria(s)),
      m = metadata(r.prompt);
    assert.equal(m.sourceRevision, s.revision);
    assert.equal(m.executionEvidence, false);
    assert.ok(m.checks.some(c => c.required && c.command.includes('checks/added/acceptance.test.mjs')));
    assert.match(r.prompt, /do not require.*package\.json/i);
    assert.ok(!m.checks.some(c => 'passed' in c || 'exitCode' in c));
  }
});
test('registration metadata remains bounded and explicitly reports omitted checks', () => {
  const state = {
    root: process.cwd(),
    revision: 'revision',
    manifest: {
      stack: [],
      digest: 'map',
      checks: Array.from({ length: 100 }, (_, i) => ({
        id: 'check' + i,
        required: i !== 0,
        command: ['node', 'checks/' + i + '.mjs'],
      })),
    },
  };
  const p = buildReviewPrompt(state, { kind: 'architecture', files: [] }, 'policy', { files: [], omitted: [] }),
    m = metadata(p);
  assert.ok(m.checks.length > 0 && m.checks.length < 100);
  assert.equal(m.totalChecks, 100);
  assert.equal(m.omittedChecks, 100 - m.checks.length);
  assert.equal(m.checks[0].required, false);
  assert.ok(Buffer.byteLength(JSON.stringify(m)) < 12000);
});
