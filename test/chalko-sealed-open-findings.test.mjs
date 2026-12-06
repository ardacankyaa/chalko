import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, loadTask, statusReport } from '../scripts/chalko/harness.mjs';
import { suppliedPriorFindings } from './support/prior-verdicts.mjs';

// task.json findings are agent-writable. Deleting an open finding, or marking it resolved, before a small edit elsewhere must not
// make the next delta review omit it; otherwise the gate says Verified with eval() still present.
// The open findings each sealed review (and the sealed delta base) reported are restored and must be judged. Synthetic reviewer only.
async function scenario(t, tamper) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-open-findings-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const w = (p, text) => writeFile(join(root, p), text);
  await w(
    'package.json',
    JSON.stringify({ name: 'p', private: true, type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await w('TASK.md', 'Never eval user input.\n');
  await w('app.mjs', 'export const run=input=>eval(input);\n');
  await w('helper.mjs', 'export const x=1;\n');
  for (let k = 0; k < 3; k++)
    await w(
      'big' + k + '.mjs',
      Array.from({ length: 150 }, (_, i) => 'export const v' + i + "='" + 'x'.repeat(30) + "';").join('\n') + '\n',
    );
  const prompts = [];
  const invokeAgent = async o => {
    prompts.push(o.prompt);
    const sees = o.prompt.includes('eval(input)'),
      prior = suppliedPriorFindings(o.prompt);
    const findings =
      sees && !prior.length
        ? [
            {
              title: 'eval of user input',
              severity: 'high',
              path: 'app.mjs',
              line: 1,
              expected: 'no eval',
              actual: 'eval(input)',
              reproduction: ['call run("process.exit()")'],
              evidence: ['app.mjs:1 eval(input)'],
            },
          ]
        : [];
    const priorFindings = prior.map(f => ({
      id: f.id,
      status: sees ? 'unresolved' : 'resolved',
      evidence: f.path + ':' + f.line + (sees ? ' still evals' : ' not present'),
    }));
    return {
      status: 'completed',
      sessionId: 's' + prompts.length,
      exitCode: 0,
      usage: {
        scope: 'session_cumulative',
        inputTokens: 10,
        outputTokens: 20,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        totalBudgetTokens: 30,
      },
      text: JSON.stringify({
        findings,
        reviewedFiles: ['app.mjs', 'helper.mjs', 'package.json', 'big0.mjs', 'big1.mjs', 'big2.mjs'],
        reviewedCriteria: ['TASK.md'],
        reviewedObjectives: ['source', 'architecture', 'security'],
        unreviewed: [],
        coverageLimits: [],
        priorFindings,
      }),
    };
  };
  const executeCheck = async c => ({
    command: c.command,
    status: 'passed',
    exitCode: 0,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output: 'ok',
  });
  let s = await createTask(root, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    maxAgentCalls: 6,
    maxTokens: 100000,
  });
  s = await runTask(s, { invokeAgent, executeCheck });
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  assert.equal(s.findings.filter(f => f.status !== 'resolved').length, 1);
  assert.ok(s.reviewDeltaBase, 'a delta base exists for the next round');
  await w('helper.mjs', 'export const x=2;\n');
  const p = join(root, '.chalko', 'task.json'),
    task = JSON.parse(await readFile(p, 'utf8'));
  tamper(task);
  await writeFile(p, JSON.stringify(task));
  assert.notEqual(
    (await statusReport(await loadTask(root))).gate.status,
    'Verified',
    'the tampered checkpoint is not Verified before any run',
  );
  const st = await loadTask(root);
  st.status = 'pending';
  st.stopReason = null;
  s = await runTask(st, { invokeAgent, executeCheck });
  const report = await statusReport(s);
  assert.notEqual(report.gate.status, 'Verified', 'eval() is still present');
  assert.ok(prompts.at(-1).includes('eval(input)'), 'the last review saw the defect');
  assert.ok(
    s.findings.some(f => f.path === 'app.mjs' && f.severity === 'high' && !f.origin && f.status !== 'resolved'),
    'the open finding and its decision fields are back in the task',
  );
  assert.ok(s.events.some(e => e.type === 'sealed-finding-restored'));
}
test('a deleted open finding is restored from the sealed review and judged again (a2 delete)', t =>
  scenario(t, task => {
    task.findings = [];
  }));
test('an open finding marked resolved without a sealed verdict is reopened (a2 resolve)', t =>
  scenario(t, task => {
    for (const f of task.findings) f.status = 'resolved';
  }));
test('saved findings retain their authenticated severity, source location and classification', t =>
  scenario(t, task => {
    for (const f of task.findings) Object.assign(f, { severity: 'low', path: 'helper.mjs', origin: 'uiux' });
  }));
