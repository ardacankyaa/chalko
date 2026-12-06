import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// A native repair that ends cleanly at its turn limit with edits on disk must not stop the task as an interrupted repair and leave an
// unverified product. A cleanly finished session's edits are verified like any other repair.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-turn-limit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(0)'] }] }),
  );
  return createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy: 'native',
    concurrency: 1,
    maxAgentCalls: 6,
    maxIterations: 1,
  });
}
const agent = (s, ending) => async o => {
  if (o.readOnly === false) {
    await writeFile(join(s.root, 'app.mjs'), 'export const answer=43;\n');
    return {
      status: 'blocked',
      reason: 'turn_limit',
      providerInvoked: true,
      usage: { inputTokens: 1, outputTokens: 1 },
      usageEvidence: { status: 'complete', terminalResultObserved: ending },
      exitCode: null,
      text: '',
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
test('a native repair that ends cleanly at its turn limit is verified instead of stopping the task', async t => {
  const s = await fixture(t);
  await runTask(s, { invokeAgent: agent(s, true) });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(s.repairs[0].status, 'applied');
  assert.equal(s.repairs[0].turnLimit, true);
  assert.equal(s.pendingMutation, false);
});
test('a turn-limit stop without a terminal result still stops as an interrupted repair', async t => {
  const s = await fixture(t);
  await runTask(s, { invokeAgent: agent(s, false) });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /Repair interrupted: turn_limit/);
});
