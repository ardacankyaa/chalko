import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, runTask, readTaskSnapshot, statusReport, saveTask } from '../scripts/chalko/harness.mjs';

test('task state residence survives quota, pause and reload without inventing idle gaps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-timeline-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'app.mjs'), 'export const value=1;\n');
  const s = await createTask(root, 'audit', { adapter: 'codex' });
  assert.ok(s.taskTimeline, 'New tasks need durable phase provenance before execution');
  await runTask(s, {
    invokeAgent: async () => ({
      status: 'quota',
      providerInvoked: false,
      reason: 'rate_limit',
      retryAt: new Date(Date.now() + 600000).toISOString(),
    }),
  });
  assert.equal(s.status, 'waiting_limit');
  await new Promise(r => setTimeout(r, 15));
  s.status = 'paused';
  await saveTask(s);
  const saved = await readTaskSnapshot(root);
  assert.ok(saved.taskTimeline.intervals.some(p => p.phase === 'quota_wait'));
  const report = await statusReport(saved);
  assert.equal(report.timing.phaseResidence.available, true);
  assert.ok(report.timing.phaseResidence.ms.quota_wait > 0);
  assert.equal(report.timing.phaseResidence.lastRecordedPhase, 'paused');
  const before = JSON.stringify(saved.taskTimeline);
  await statusReport(saved);
  assert.equal(
    JSON.stringify((await readTaskSnapshot(root)).taskTimeline),
    before,
    'Status must not manufacture timeline observations',
  );
});
