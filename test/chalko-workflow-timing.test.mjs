import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
test('verified elapsed time persists without counting a later human return as task completion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-workflow-time-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, reviewStrategy: 'combined-small' });
  let calls = 0;
  const invokeAgent = async () => {
    calls++;
    return {
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: 1 },
      text: JSON.stringify({
        findings: [],
        reviewedFiles: s.reviewJobs[0].files,
        reviewedObjectives: ['source', 'architecture', 'security'],
      }),
    };
  };
  await runTask(s, { invokeAgent });
  let r = await statusReport(s);
  assert.equal(r.gate.status, 'Verified');
  assert.ok(r.timing.timeToVerifiedMs >= 0);
  const first = r.timing.timeToVerifiedMs,
    at = r.timing.verifiedAt;
  await new Promise(r => setTimeout(r, 20));
  await runTask(s, { invokeAgent });
  r = await statusReport(s);
  assert.equal(calls, 1);
  assert.equal(r.timing.timeToVerifiedMs, first);
  assert.equal(r.timing.verifiedAt, at);
  await writeFile(join(root, 'main.mjs'), 'export const value=2;');
  r = await statusReport(s);
  assert.equal(r.gate.status, 'Needs review');
  assert.equal(r.timing.timeToVerifiedMs, null);
  assert.equal(r.timing.verifiedAt, null);
});
