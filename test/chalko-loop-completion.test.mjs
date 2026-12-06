import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, loadTask, statusReport } from '../scripts/chalko/harness.mjs';
import { loopPhase } from '../scripts/chalko/improvement-policy.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// The loop's phases are explicit, each repair round's progress is measured, and a finding that two repairs leave
// exactly as it was stops being retried; with nothing else to do the loop stops as no progress, never Verified. Synthetic fixtures only.
test('loop phases follow the build, polish and stabilize rules', () => {
  const base = {
    mode: 'fix',
    options: { improveUX: true, maxIterations: 4 },
    manifest: { visualReview: { views: ['m'] } },
  };
  assert.equal(loopPhase({ ...base, iterations: 0 }), 'build');
  assert.equal(loopPhase({ ...base, iterations: 1, improvementScope: { revision: 'r1' } }), 'polish');
  assert.equal(
    loopPhase({ ...base, iterations: 2, improvementScope: { revision: 'r1', extendedRevision: 'r2' } }),
    'stabilize',
    'the one polish round is used',
  );
  assert.equal(
    loopPhase({ ...base, iterations: 3, improvementScope: { revision: 'r1' } }),
    'stabilize',
    'no round would remain after a polish round',
  );
  assert.equal(
    loopPhase({ mode: 'fix', options: { maxIterations: 4 }, iterations: 1 }),
    'repair',
    'without UX improvements there is no polish',
  );
});
async function fixture(t, { maxIterations = 4 } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-loop-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(join(root, 'notes.mjs'), 'export const note=1;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(0)'] }] }),
  );
  return createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy: 'native',
    concurrency: 1,
    maxAgentCalls: 30,
    maxIterations,
  });
}
// The repair changes an unrelated file each time, so the source changes but the reported defect never does.
const stuck = (s, counts) => async o => {
  if (o.readOnly === false) {
    counts.repairs++;
    await writeFile(join(s.root, 'notes.mjs'), 'export const note=' + (counts.repairs + 1) + ';\n');
    return {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 1, outputTokens: 1 },
      exitCode: 0,
      text: 'done',
    };
  }
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    code = await readFile(join(s.root, 'app.mjs'), 'utf8');
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 1, outputTokens: 1 },
      exitCode: 0,
      text: JSON.stringify({
        findings:
          code.includes('42') && paths.includes('app.mjs')
            ? [
                {
                  title: 'Wrong answer',
                  severity: 'high',
                  path: 'app.mjs',
                  line: 1,
                  expected: '43',
                  actual: '42',
                  reproduction: ['run'],
                  evidence: ['app.mjs:1'],
                },
              ]
            : [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'x',
      }),
    },
    () => code.includes('42'),
  );
};
test('a finding two repairs leave unchanged is not retried, and the loop stops as no progress instead of using every round', async t => {
  const s = await fixture(t),
    counts = { repairs: 0 };
  await runTask(s, { invokeAgent: stuck(s, counts) });
  assert.equal(counts.repairs, 2, 'two repairs, not four');
  assert.notEqual(s.status, 'verified');
  assert.match(s.stopReason, /^No progress: 1 finding\(s\) stayed unchanged after 2 repairs: Wrong answer/);
  const report = await statusReport(s);
  assert.notEqual(report.gate.status, 'Verified');
  assert.equal(report.loop.phase, 'repair');
  assert.deepEqual(
    report.loop.stalled.map(f => f.title),
    ['Wrong answer'],
  );
  assert.deepEqual(
    report.loop.rounds.map(r => [r.attempted, r.closed, r.unchanged, r.sourceChanged]),
    [
      [1, 0, 1, true],
      [1, 0, 1, true],
    ],
  );
  // The stall survives a restart: resuming does not spend a third repair on it.
  const again = await loadTask(s.root);
  again.status = 'running';
  await runTask(again, { invokeAgent: stuck(again, counts) });
  assert.equal(counts.repairs, 2);
});
test('a repair that fixes the finding is measured as progress and the loop verifies', async t => {
  const s = await fixture(t),
    counts = { repairs: 0 };
  const fixes = async o => {
    if (o.readOnly === false) {
      counts.repairs++;
      await writeFile(join(s.root, 'app.mjs'), 'export const answer=43;\n');
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: 'done',
      };
    }
    return stuck(s, counts)(o);
  };
  await runTask(s, { invokeAgent: fixes });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(counts.repairs, 1);
  assert.deepEqual(
    (await statusReport(s)).loop.rounds.map(r => [r.attempted, r.closed, r.unchanged]),
    [[1, 1, 0]],
  );
});
