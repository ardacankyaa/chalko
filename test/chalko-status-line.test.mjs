import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArguments } from '../scripts/chalko.mjs';
import { formatStatusLine } from '../scripts/chalko/status-line.mjs';

// `chalko status --statusline` prints one line for a terminal status bar (Claude Code `statusLine`). It is the
// same verdict `chalko status` computes, never a cached or optimistic one; usage that is unknown is said to be unknown.

const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const base = over => ({
  gate: { status: 'Needs review', reasons: [] },
  status: 'needs_review',
  mode: 'fix',
  checks: [
    { required: true, current: true, evidence: { status: 'passed', exitCode: 0 } },
    { required: true, current: false, evidence: null },
  ],
  reviewedScopes: 3,
  totalScopes: 4,
  handoff: { open: [{}, {}], openCount: 2 },
  agentCalls: 7,
  budgetPlan: { maxAgentCalls: 24 },
  usage: { totalBudgetTokens: 342210, unknownCalls: 0 },
  pendingUsageCalls: 0,
  loop: { phase: 'repair', iterations: 1, maxIterations: 3 },
  routing: { reviewer: { adapter: 'claude', separate: false } },
  retryAt: null,
  ...over,
});

test('the line names the verdict, open work, budget and usage', () => {
  assert.equal(
    formatStatusLine(base()),
    'CHALKO Needs review | checks 1/2 | reviews 3/4 | 2 open | fix round 1/3 | 7/24 calls | 342.2k tokens',
  );
  assert.equal(
    formatStatusLine(
      base({
        gate: { status: 'Verified', reasons: [] },
        status: 'verified',
        handoff: { open: [] },
        checks: [{ required: true, current: true, evidence: { status: 'passed', exitCode: 0 } }],
        reviewedScopes: 4,
        mode: 'audit',
        usage: { totalBudgetTokens: 900, unknownCalls: 0 },
      }),
    ),
    'CHALKO Verified | checks 1/1 | reviews 4/4 | 0 open | 7/24 calls | 900 tokens',
  );
});

test('unknown usage is never shown as zero or as a complete count', () => {
  assert.match(
    formatStatusLine(base({ usage: { totalBudgetTokens: 1200, unknownCalls: 2 } })),
    /1\.2k tokens \+ 2 calls unknown/,
  );
  assert.match(
    formatStatusLine(base({ usage: { totalBudgetTokens: 0, unknownCalls: 1 } })),
    /0 tokens \+ 1 call unknown/,
  );
});

test('a quota wait, a running task and a separate reviewer are named', () => {
  assert.match(
    formatStatusLine(base({ status: 'waiting_limit', retryAt: '2026-11-24T14:20:31.000Z' })),
    /^CHALKO Needs review \| quota wait \|.*\| until 2026-11-24 14:20 UTC$/,
  );
  assert.match(formatStatusLine(base({ status: 'running' })), /^CHALKO running \(gate Needs review\) \|/);
  assert.match(
    formatStatusLine(base({ routing: { reviewer: { adapter: 'codex', separate: true } } })),
    /\| reviewer codex/,
  );
  assert.doesNotMatch(
    formatStatusLine(base()),
    /reviewer/,
    'no reviewer field when the agent reviews its own work, as before',
  );
});

test('report text cannot inject terminal control sequences and the line stays bounded', () => {
  const line = formatStatusLine(
    base({ gate: { status: 'Needs\u001b[31m review\u0007' + 'x'.repeat(400), reasons: [] } }),
  );
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/);
  assert.ok(line.length <= 200, line.length);
});

test('--statusline belongs to status alone and conflicts with --json', () => {
  assert.equal(parseArguments(['status', '.', '--statusline']).flags.statusline, true);
  assert.throws(() => parseArguments(['status', '.', '--statusline', '--json']), /statusline/i);
  assert.throws(() => parseArguments(['audit', '.', '--statusline']), /statusline/i);
});

test('the CLI prints one line and exits 0 with or without a task', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-statusline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const none = await exec(process.execPath, [cli, 'status', root, '--statusline']);
  assert.equal(none.stdout, 'CHALKO no task here\n', 'a status bar must not show an error stack or fail');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e 0' } }));
  await writeFile(join(root, 'app.js'), 'export default 1;\n');
  await exec(process.execPath, [cli, 'audit', root, '--checks-only', '--json']).catch(error => {
    if (error.code !== 2) throw error;
  });
  const line = await exec(process.execPath, [cli, 'status', root, '--statusline']);
  assert.match(
    line.stdout,
    /^CHALKO Needs review \| checks 0\/1 \| reviews 0\/\d+ \| \d+ open \| 0\/24 calls \| 0 tokens\n$/,
  );
  await writeFile(join(root, '.chalko', 'task.json'), '{broken');
  const broken = await exec(process.execPath, [cli, 'status', root, '--statusline']);
  assert.match(broken.stdout, /^CHALKO status unavailable: /);
});

test('the open count is the handoff total, not the length of its bounded list', () => {
  assert.match(
    formatStatusLine(base({ handoff: { open: Array(20).fill({}), openCount: 95 } })),
    /\| 95 open \|/,
    'before the fix the bar showed the 20 listed items',
  );
});

test('a paused, blocked or pending task and a partial audit say so', () => {
  for (const status of ['paused', 'blocked', 'pending'])
    assert.ok(formatStatusLine(base({ status })).startsWith('CHALKO Needs review | ' + status + ' | checks'), status);
  assert.match(formatStatusLine(base({ partialAudit: true })), /^CHALKO Needs review \[PARTIAL AUDIT\] \|/);
  assert.doesNotMatch(formatStatusLine(base()), /paused|blocked|PARTIAL/);
});

test('spend includes recovered allowances, and recovered calls without a bound count as unknown', () => {
  assert.match(
    formatStatusLine(
      base({
        usage: { totalBudgetTokens: 1000, recoveredAllowanceTokens: 500, unknownCalls: 0, unboundedRecoveredCalls: 1 },
      }),
    ),
    /\| 1\.5k tokens \+ 1 call unknown$/,
  );
  assert.match(
    formatStatusLine(
      base({ usage: { totalBudgetTokens: null, inputTokens: null, outputTokens: null, unknownCalls: 1 } }),
    ),
    /\| tokens unknown \+ 1 call unknown$/,
    'missing counters are not shown as 0 tokens',
  );
});

test('only a missing state folder or checkpoint reads as no task', async () => {
  const { unavailableStatusLine } = await import('../scripts/chalko/status-line.mjs');
  const missing = path => Object.assign(Error('ENOENT: no such file'), { code: 'ENOENT', path });
  assert.equal(
    unavailableStatusLine(missing(['C:', 'work', 'app', '.chalko'].join(String.fromCharCode(92)))),
    'CHALKO no task here',
  );
  assert.equal(unavailableStatusLine(missing('/work/app/.chalko/task.json')), 'CHALKO no task here');
  assert.match(
    unavailableStatusLine(missing('/work/app/src/removed.js')),
    /^CHALKO status unavailable: /,
    'a file removed while the report was built must not hide a live task',
  );
});
