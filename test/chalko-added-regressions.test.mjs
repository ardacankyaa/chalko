import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
async function fixture(t, mode = 'fix') {
  const root = await mkdtemp(join(tmpdir(), 'chalko-added-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
  );
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  const original =
    "import assert from 'node:assert/strict';import {answer} from '../app.mjs';assert.equal(answer,43);\n";
  await writeFile(join(root, 'checks/public.mjs'), original);
  await writeFile(
    join(root, 'TASK.md'),
    'Export 43. Original validation is immutable. Add any regression tests as separate checks/added/*.test.mjs files.\n',
  );
  return {
    root,
    original,
    state: await createTask(root, mode, {
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      repairStrategy: 'native',
      maxIterations: 1,
    }),
  };
}
function nativeBoundary(f, { expected = 43, changeOriginal = false, extraConfig = false } = {}) {
  return async o => {
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (o.readOnly === false) {
      await writeFile(join(f.root, 'app.mjs'), 'export const answer=43;\n');
      await mkdir(join(f.root, 'checks/added'), { recursive: true });
      await writeFile(
        join(f.root, 'checks/added/answer.test.mjs'),
        "import assert from 'node:assert/strict';import {answer} from '../../app.mjs';assert.equal(answer," +
          expected +
          ');\n',
      );
      if (changeOriginal) await writeFile(join(f.root, 'checks/public.mjs'), 'process.exit(0);\n');
      if (extraConfig) await writeFile(join(f.root, 'checks/added/eslint.config.mjs'), 'export default [];\n');
      return { status: 'completed', usage, text: 'Applied source change and added one isolated regression.' };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    const broken = (await readFile(join(f.root, 'app.mjs'), 'utf8')).includes('42');
    return withVerdicts(
      o.prompt,
      {
        status: 'completed',
        usage,
        text: JSON.stringify({
          reviewedFiles: paths,
          reviewedCriteria: ['TASK.md'],
          findings:
            broken && paths.includes('app.mjs')
              ? [
                  {
                    path: 'app.mjs',
                    line: 1,
                    title: 'Wrong answer',
                    severity: 'high',
                    expected: '43',
                    actual: '42',
                    reproduction: ['node checks/public.mjs'],
                    evidence: ['app.mjs:1'],
                  },
                ]
              : [],
        }),
      },
      () => broken,
    );
  };
}
test('an isolated added regression is executed and protected without invalidating unchanged original validation', async t => {
  const f = await fixture(t);
  await runTask(f.state, { invokeAgent: nativeBoundary(f) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  assert.equal(await readFile(join(f.root, 'checks/public.mjs'), 'utf8'), f.original);
  const added = f.state.manifest.checks.find(c => c.command.at(-1) === 'checks/added/answer.test.mjs');
  assert.ok(added, 'New regression must be a required executable check, not a silent exception');
  assert.equal(added.required, true);
  const evidence = f.state.evidence.filter(e => e.checkId === added.id).at(-1);
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.status, 'passed');
  assert.equal(evidence.revision, f.state.revision);
  assert.equal(evidence.endRevision, f.state.revision);
  assert.equal((await statusReport(f.state)).gate.status, 'Verified');
});
test('a failing newly added regression prevents Verified even when original assertions pass', async t => {
  const f = await fixture(t);
  await runTask(f.state, { invokeAgent: nativeBoundary(f, { expected: 44 }) });
  const added = f.state.manifest.checks.find(c => c.command.at(-1) === 'checks/added/answer.test.mjs');
  assert.ok(added, 'The new assertion must be discovered');
  assert.ok(f.state.evidence.some(e => e.checkId === added.id && e.status === 'failed' && e.exitCode !== 0));
  assert.notEqual((await statusReport(f.state)).gate.status, 'Verified');
  assert.equal(await readFile(join(f.root, 'checks/public.mjs'), 'utf8'), f.original);
});
test('adding a regression never permits rewriting the original validator', async t => {
  const f = await fixture(t);
  await runTask(f.state, { invokeAgent: nativeBoundary(f, { changeOriginal: true }) });
  assert.equal(f.state.status, 'blocked');
  assert.equal(f.state.pendingMutation, true);
  assert.match(f.state.stopReason, /tests\/quality criteria/);
});
test('an isolated regression exception does not permit new lint or quality configuration', async t => {
  const f = await fixture(t);
  await runTask(f.state, { invokeAgent: nativeBoundary(f, { extraConfig: true }) });
  assert.equal(f.state.status, 'blocked');
  assert.equal(f.state.pendingMutation, true);
  assert.match(f.state.stopReason, /tests\/quality criteria/);
});
test('more than sixteen added regressions all run and a late failure blocks Verified', async t => {
  const f = await fixture(t, 'audit'),
    state = f.state;
  await writeFile(join(f.root, 'app.mjs'), 'export const answer=43;\n');
  await mkdir(join(f.root, 'checks/added'));
  const paths = Array.from({ length: 17 }, (_, i) => 'checks/added/answer-' + String(i).padStart(2, '0') + '.test.mjs');
  for (const path of paths)
    await writeFile(
      join(f.root, path),
      path === paths.at(-1) ? "throw Error('Late regression failed');\n" : '// Passing isolated regression\n',
    );
  await runTask(state, { invokeAgent: nativeBoundary(f) });
  const checks = state.manifest.checks.filter(c => paths.includes(c.command.at(-1)));
  assert.equal(checks.length, paths.length);
  for (const check of checks) {
    const result = state.evidence.find(e => e.checkId === check.id);
    assert.ok(result, check.command.at(-1));
    assert.equal(result.status, check.command.at(-1) === paths.at(-1) ? 'failed' : 'passed');
    assert.equal(result.revision, state.revision);
  }
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});
test('overflowing the bounded regression inventory blocks without running partial checks or reviews', async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, 'checks/added'));
  for (let i = 0; i < 65; i++)
    await writeFile(join(f.root, 'checks/added', 'answer-' + i + '.test.mjs'), '// Isolated regression\n');
  const current = await statusReport(f.state);
  assert.equal(current.gate.status, 'Blocked');
  assert.ok(current.gate.reasons.some(r => /65.*64/.test(r)));
  await runTask(f.state, {
    invokeAgent: () => assert.fail('No source review before complete discovery'),
    executeCheck: () => assert.fail('No partial checks before complete discovery'),
  });
  assert.equal(f.state.status, 'blocked');
  assert.match(f.state.stopReason, /65.*64/);
  assert.equal(f.state.evidence.at(-1).status, 'blocked');
  assert.equal(f.state.evidence.at(-1).exitCode, null);
  assert.equal((await statusReport(f.state)).gate.status, 'Blocked');
});
