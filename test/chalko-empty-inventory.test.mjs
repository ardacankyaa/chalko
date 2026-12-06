import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-empty-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
const clean = () => ({
  status: 'completed',
  usage: { input_tokens: 1, output_tokens: 1 },
  text: '{"findings":[],"reviewedFiles":[],"reviewedCriteria":[]}',
});
test('an empty source inventory stops before an unnecessary model dispatch', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let calls = 0;
  await runTask(state, {
    invokeAgent: async () => {
      calls++;
      return clean();
    },
  });
  assert.equal(calls, 0);
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.totalScopes, 0);
  assert.equal(report.reviewedScopes, 0);
  assert.match(report.stopReason, /No reviewable.*files/);
});
test('an entirely Git-ignored target cannot become Verified from a no-op custom check and an empty model report', async t => {
  const parent = await fixture(t);
  assert.equal((await runCommand({ command: ['git', 'init', '-q'], cwd: parent, timeoutMs: 10000 })).exitCode, 0);
  await writeFile(join(parent, '.gitignore'), 'ignored-child/\n');
  const root = join(parent, 'ignored-child');
  await mkdir(root);
  await writeFile(join(root, 'app.mjs'), 'export const broken=true;');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'literal-check', command: ['node', '-e', 'process.exit(0)'] }] }),
  );
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  assert.equal(state.manifest.files.length, 0);
  assert.equal(state.manifest.checks.length, 1);
  let calls = 0;
  await runTask(state, {
    invokeAgent: async () => {
      calls++;
      return clean();
    },
  });
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.equal(calls, 0);
  assert.equal(state.evidence.length, 0);
  assert.equal(report.totalScopes, 0);
  assert.match(report.stopReason, /Git ignore|exclusions/);
});
