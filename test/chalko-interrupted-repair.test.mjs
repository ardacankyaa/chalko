import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, runTask, loadTask, saveTask } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
test('a native repair throwing after a write consumes its round and cannot bypass the resume budget', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-interrupted-round-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(join(root, 'checks/test.mjs'), 'process.exit(0);');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer=1;\n');
  const state = await createTask(root, 'fix', {
    trustChecks: true,
    repairStrategy: 'native',
    concurrency: 1,
    maxIterations: 1,
  });
  const review = async o =>
    withVerdicts(
      o.prompt,
      {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({
          reviewedFiles: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
          findings: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]).includes('app.js')
            ? [
                {
                  title: 'Bad answer',
                  severity: 'high',
                  path: 'app.js',
                  line: 1,
                  expected: '3',
                  actual: await readFile(join(root, 'app.js'), 'utf8'),
                  reproduction: ['Read exported answer'],
                  evidence: ['app.js:1'],
                },
              ]
            : [],
        }),
      },
      () => true,
    );
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      await writeFile(join(root, 'app.js'), 'export const answer=2;\n');
      throw Error('Native connection lost after write');
    },
  });
  assert.equal(state.pendingMutation, true, state.stopReason);
  assert.equal(state.iterations, 1);
  assert.equal(state.repairs[0].status, 'interrupted');
  const recovered = await loadTask(root);
  await saveTask(recovered);
  const again = await loadTask(root);
  assert.equal(again.iterations, 1);
  assert.equal(again.repairs.length, 1);
  again.pendingMutation = false;
  again.active = null;
  await runTask(again, {
    invokeAgent: async o => {
      assert.equal(o.readOnly, true, 'reconciliation must not grant another repair round');
      return review(o);
    },
  });
  assert.equal(again.iterations, 1);
  assert.match(again.stopReason, /iteration budget/i);
  assert.equal(again.status, 'needs_review');
});
