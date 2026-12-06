import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
async function scenario(t, { maxAgentCalls, repairStrategy, fallback = false }) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-repair-reserve-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    repairStrategy,
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls,
  });
  let mutations = 0,
    proposals = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        proposals++;
        return {
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1 },
          text: fallback
            ? JSON.stringify({ needsNative: true, reason: 'Needs native edit' })
            : JSON.stringify({
                edits: [
                  {
                    path: 'app.js',
                    expectedHash: state.manifest.fileHashes['app.js'],
                    content: 'export const answer=43;\n',
                  },
                ],
              }),
        };
      }
      if (!o.readOnly) {
        mutations++;
        await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
        return { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 }, text: 'repaired' };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        broken = (await readFile(join(root, 'app.js'), 'utf8')).includes('42');
      const finding = {
        title: 'Wrong answer',
        severity: 'high',
        path: 'app.js',
        line: 1,
        expected: '43',
        actual: '42',
        reproduction: ['Read answer'],
        evidence: ['app.js:1'],
      };
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1 },
          text: JSON.stringify({ reviewedFiles: paths, findings: broken && paths.includes('app.js') ? [finding] : [] }),
        },
        () => broken,
      );
    },
  });
  return {
    state,
    mutations,
    proposals,
    source: await readFile(join(root, 'app.js'), 'utf8'),
    report: await statusReport(state),
  };
}
test('a final repair slot cannot consume the source-review calls needed after mutation', async t => {
  const r = await scenario(t, { maxAgentCalls: 3, repairStrategy: 'native' });
  assert.equal(r.mutations, 0);
  assert.equal(r.state.calls, 2);
  assert.equal(r.state.iterations, 0);
  assert.match(r.source, /42/);
  assert.match(r.state.stopReason, /reserv.*review/i);
  assert.equal(r.report.gate.status, 'Needs review');
});
test('automatic native fallback rechecks the final-review reserve after its read-only proposal', async t => {
  const r = await scenario(t, { maxAgentCalls: 5, repairStrategy: 'auto', fallback: true });
  assert.equal(r.proposals, 1);
  assert.equal(r.mutations, 0);
  assert.equal(r.state.calls, 3);
  assert.equal(r.state.pendingMutation, false);
  assert.match(r.source, /42/);
  assert.match(r.state.stopReason, /reserv.*review/i);
  assert.equal(r.state.status, 'needs_review');
});
test('enough call budget permits one proposal and fresh final source/architecture review', async t => {
  const r = await scenario(t, { maxAgentCalls: 5, repairStrategy: 'proposal' });
  assert.equal(r.proposals, 1);
  assert.equal(r.state.calls, 5);
  assert.equal(r.state.iterations, 1);
  assert.match(r.source, /43/);
  assert.equal(r.report.gate.status, 'Verified');
  assert.equal(
    r.state.findings.every(f => f.status === 'resolved'),
    true,
  );
});
