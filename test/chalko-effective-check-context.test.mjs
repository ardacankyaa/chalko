import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask } from '../scripts/chalko/harness.mjs';
import { buildReviewPrompt } from '../scripts/chalko/prompts.mjs';
async function fixture(t, { scripts = {}, checks = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-check-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const n=1;\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts }));
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ checks }));
  return createTask(root, 'audit', { reviewStrategy: 'combined-small' });
}
test('combined source/architecture context includes custom checks instead of a stale no-checks inventory', async t => {
  const s = await fixture(t, { checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }] });
  assert.ok(s.manifest.checks.some(c => c.id === 'runtime-ui'));
  const prompt = buildReviewPrompt(s, s.reviewJobs[0], '', { files: [], omitted: [] });
  const line = prompt.split('\n').find(l => l.startsWith('Validation checks:'));
  assert.match(line, /runtime-ui/);
  assert.match(line, /capture\.mjs/);
  assert.ok(!line.includes('None discovered'));
});
test('policy override replaces the autodiscovered command in reviewer metadata', async t => {
  const s = await fixture(t, {
    scripts: { test: 'node old-check.mjs' },
    checks: [{ id: 'test', command: ['node', 'current-contract.mjs'] }],
  });
  const line = s.manifest.digest.split('\n').find(l => l.startsWith('Validation checks:'));
  assert.match(line, /current-contract\.mjs/);
  assert.ok(!line.includes('npm --ignore-scripts run test'));
  assert.match(line, /required/);
});
test('bounded reviewer summaries do not remove required checks from the executable manifest', async t => {
  const checks = Array.from({ length: 30 }, (_, i) => ({ id: 'policy-' + i, command: ['node', '--version'] }));
  const s = await fixture(t, { checks });
  assert.equal(s.manifest.checks.length, 30);
  assert.ok(s.manifest.checks.some(c => c.id === 'policy-29' && c.required === true));
  const line = s.manifest.digest.split('\n').find(l => l.startsWith('Validation checks:'));
  assert.match(line, /additional checks retained in the full manifest/);
  assert.ok(line.length < 10000);
});
test('literal dollar replacement sequences in check argv cannot expand into misleading inventory text', async t => {
  const s = await fixture(t, { checks: [{ id: 'literal', command: ['node', '-e', "console.log('$&')"] }] });
  const line = s.manifest.digest.split('\n').find(l => l.startsWith('Validation checks:'));
  assert.ok(line.includes("console.log('$&')"));
});
