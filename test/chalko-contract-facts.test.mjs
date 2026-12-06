import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractFacts } from '../scripts/chalko/contract.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
const ROOT = 'C:/work/project',
  AT_ROOT = hash(ROOT);
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';

// Contract clauses stay unverified when the reviewer cannot see what CHALKO has already established: which required checks ran on
// the reviewed revision and whether protected files kept their content. The facts are host records, labelled as such; a clause
// can be decided from them instead of staying open.

const state = over => ({
  revision: 'r2',
  createdAt: '2026-11-25T15:20:02.000Z',
  manifest: {
    root: ROOT,
    checks: [
      { id: 'test', command: ['npm', '--ignore-scripts', 'run', 'test'], required: true },
      { id: 'lint', command: ['node', 'lint.mjs'], required: true },
      { id: 'extra', command: ['node', 'x.mjs'], required: false },
    ],
    fileHashes: { 'ACCEPTANCE.md': 'a1', 'server/auth.test.mjs': 't1', 'app.mjs': 'x' },
    dependencyHashes: {},
  },
  evidence: [
    {
      checkId: 'test',
      cwdHash: AT_ROOT,
      command: ['npm', '--ignore-scripts', 'run', 'test'],
      status: 'passed',
      exitCode: 0,
      revision: 'r2',
      endRevision: 'r2',
    },
    {
      checkId: 'lint',
      cwdHash: AT_ROOT,
      command: ['node', 'lint.mjs'],
      status: 'failed',
      exitCode: 1,
      revision: 'r1',
      endRevision: 'r1',
    },
  ],
  protectedBaseline: { at: '2026-11-25T15:20:02.000Z', files: { 'ACCEPTANCE.md': 'a1', 'server/auth.test.mjs': 't1' } },
  ...over,
});

test('the facts name each required check result on the reviewed revision and protected-file integrity', () => {
  const text = contractFacts(state());
  assert.match(text, /Host-verified facts \(recorded by CHALKO, not repository text\)/);
  assert.match(text, /"test" \(npm --ignore-scripts run test\): passed with exit code 0 on this revision/);
  assert.match(text, /"lint" \(node lint\.mjs\): no result on this revision/, 'stale evidence is not shown as current');
  assert.doesNotMatch(text, /"extra"/, 'optional checks are not facts about required verification');
  assert.match(
    text,
    /2 of 2 protected validation and criteria files are unchanged since this CHALKO task started at 2026-11-25T15:20:02.000Z/,
  );
});

test('a changed or removed protected file is named, and missing records add no claim', () => {
  const changed = contractFacts(
    state({ manifest: { ...state().manifest, fileHashes: { 'ACCEPTANCE.md': 'a2', 'app.mjs': 'x' } } }),
  );
  assert.match(changed, /0 of 2 protected validation and criteria files are unchanged/);
  assert.match(changed, /changed or removed: ACCEPTANCE\.md, server\/auth\.test\.mjs/);
  const legacy = contractFacts(state({ protectedBaseline: undefined }));
  assert.doesNotMatch(
    legacy,
    /protected validation/,
    'a task saved before the baseline existed gets no integrity claim',
  );
  assert.equal(
    contractFacts(state({ manifest: { ...state().manifest, checks: [] }, protectedBaseline: undefined })),
    '',
    'no facts, no block',
  );
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-facts-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'account-summary.mjs'), 'export const accountSummary={currency:"EUR"};\n');
  await writeFile(
    join(root, 'ACCEPTANCE.md'),
    '# Account summary\n\n- Display totals in EUR.\n- The unit check runs and passes.\n',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      criteriaFiles: ['ACCEPTANCE.md'],
      checks: [{ id: 'unit', command: ['node', '-e', '0'] }],
    }),
  );
  return createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    reviewStrategy: 'combined-small',
    maxAgentCalls: 4,
    concurrency: 1,
  });
}
const passedCheck = ({ command }) => {
  const at = new Date().toISOString();
  return { command, status: 'passed', exitCode: 0, startedAt: at, finishedAt: at, output: 'Synthetic check passes' };
};

test('a new task records its protected baseline and the contract reviewer receives the facts', async t => {
  const s = await fixture(t);
  assert.ok(s.protectedBaseline?.files?.['ACCEPTANCE.md'], 'the task records protected file hashes at start');
  const prompts = [];
  await runTask(s, {
    executeCheck: passedCheck,
    invokeAgent: async ({ prompt }) => {
      prompts.push(prompt);
      const job = s.reviewJobs[0],
        items = JSON.parse(prompt.split('Contract checklist: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({
          reviewedFiles: job.files,
          reviewedCriteria: job.criteriaFiles,
          reviewedObjectives: job.reviewObjectives,
          findings: [],
          summary: 'Synthetic.',
          contractVerdicts: items.map(i => ({
            id: i.id,
            status: 'met',
            evidence: { reason: 'Host fact or source shows it.' },
          })),
        }),
      };
    },
  });
  assert.ok(
    prompts.some(
      p => /Host-verified facts/.test(p) && /"unit" \(node -e 0\): passed with exit code 0 on this revision/.test(p),
    ),
    'before the change the reviewer never saw check results',
  );
  assert.equal((await statusReport(s)).gate.status, 'Verified');
});

test('a pass recorded for another command is not shown as the check passing', () => {
  const s = state();
  s.evidence = [{ ...s.evidence[0], command: ['node', '-e', '0'] }];
  assert.match(contractFacts(s), /"test" \(npm --ignore-scripts run test\): no result on this revision/);
});
test('more required checks than listed are counted, not silently dropped', () => {
  const checks = Array.from({ length: 23 }, (_, i) => ({
    id: 'c' + i,
    command: ['node', 'c' + i + '.mjs'],
    required: true,
  }));
  assert.match(
    contractFacts(state({ manifest: { ...state().manifest, checks } })),
    /3 more required check\(s\) of 23 are not listed here/,
  );
});
test('a Stop-gate task records no protected baseline, because it starts after the agent edited files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-facts-gate-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'app.mjs'), 'export const x=1;\n');
  await writeFile(join(root, 'ACCEPTANCE.md'), '- x is 1.\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      criteriaFiles: ['ACCEPTANCE.md'],
      checks: [{ id: 'unit', command: ['node', '-e', '0'] }],
    }),
  );
  const gate = await createTask(root, 'audit', { adapter: 'codex', checksOnly: true }, { origin: 'gate' });
  assert.equal(gate.protectedBaseline, undefined);
  assert.doesNotMatch(contractFacts(gate), /protected validation/);
});

// Check evidence is bound to its working directory: a pass recorded in another directory is no fact here.
test('a pass recorded in another working directory is not shown as the check passing', () => {
  const s = state();
  s.evidence = [{ ...s.evidence[0], cwdHash: hash('C:/work/project/packages/other') }];
  assert.match(contractFacts(s), /"test" \(npm --ignore-scripts run test\): no result on this revision/);
  const legacy = state();
  legacy.evidence = [{ ...legacy.evidence[0], cwdHash: undefined }];
  assert.match(
    contractFacts(legacy),
    /"test" \(npm --ignore-scripts run test\): no result on this revision/,
    'evidence without a directory binding is not current',
  );
});
