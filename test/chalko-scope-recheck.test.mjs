import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { parseArguments } from '../scripts/chalko.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'synthetic check',
});
const finding = {
  title: 'Missing generic source name',
  severity: 'low',
  path: 'data/a.json',
  line: 1,
  expected: 'Consumer handles available source name',
  actual: 'Historical fixture omitted the consumer context',
  reproduction: ['Inspect source plus consuming code'],
  evidence: ['data/a.json:1'],
};
function review(o, { historical = false } = {}) {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return withVerdicts(o.prompt, {
    status: 'completed',
    text: JSON.stringify({
      findings: historical && paths.includes('data/a.json') ? [finding] : [],
      reviewedFiles: paths,
      summary: 'Synthetic current source inspection',
    }),
    usage: { inputTokens: 10, outputTokens: 5 },
  });
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-recheck-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'data'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const name = raw => raw.product_name_tr || raw.product_name;\n');
  for (let i = 0; i < 10; i++) await writeFile(join(root, 'entry-' + i + '.js'), 'export const value=' + i + ';');
  for (const n of ['a', 'b', 'c'])
    await writeFile(join(root, 'data', n + '.json'), JSON.stringify({ product_name_tr: 'Turkish-only name' }));
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  await runTask(state, { executeCheck: success, invokeAgent: async o => review(o, { historical: true }) });
  assert.equal(state.status, 'needs_review');
  assert.ok(state.reviewJobs.some(j => j.id === 'source-data'));
  return { root, state };
}
test('resume accepts explicit bounded scope recheck and supporting path flags', () => {
  const parsed = parseArguments(['resume', '.', '--recheck-scope', 'source-data', '--review-support', 'app.js']);
  assert.equal(parsed.flags.recheckScope, 'source-data');
  assert.deepEqual(parsed.flags.reviewSupport, ['app.js']);
});
test('a queued recheck reruns only its unchanged scope and settles its prior finding through a fresh normal review', async t => {
  const { root, state } = await fixture(t),
    oldChecks = JSON.stringify(state.evidence),
    other = state.reviews.filter(r => r.jobId !== 'source-data').map(r => r.logHash),
    oldCalls = state.calls,
    raw = await readFile(join(root, 'data/a.json'), 'utf8');
  state.reviewRechecks = [
    {
      id: 'fixture-request',
      scopeId: 'source-data',
      support: ['app.js'],
      requestedAt: new Date().toISOString(),
      status: 'pending',
    },
  ];
  const calls = [];
  await runTask(state, {
    executeCheck: success,
    invokeAgent: async o => {
      calls.push(o);
      assert.match(o.prompt, /supporting evidence/i);
      assert.match(o.prompt, /raw\.product_name_tr/);
      return review(o);
    },
  });
  assert.equal(calls.length, 1, 'cached unrelated scopes must stay cached');
  assert.match(calls[0].prompt, /Assigned paths: \["data\/a\.json","data\/b\.json","data\/c\.json"\]/);
  assert.equal(state.calls, oldCalls + 1);
  assert.equal(state.status, 'verified');
  assert.equal(state.findings[0].status, 'resolved');
  assert.equal(state.findings[0].resolution.method, 'explicit-review-verdict');
  assert.equal(JSON.stringify(state.evidence), oldChecks);
  assert.deepEqual(
    state.reviews.filter(r => r.jobId !== 'source-data').map(r => r.logHash),
    other,
  );
  assert.equal(state.reviewRechecks[0].status, 'completed');
  assert.ok(state.reviewRechecks[0].logHash);
  assert.ok(
    !state.reviews.at(-1).reviewedFiles.includes('app.js'),
    'support snapshots do not invent inspected coverage',
  );
  assert.equal(await readFile(join(root, 'data/a.json'), 'utf8'), raw);
  assert.deepEqual(state.accepted ?? [], []);
});
