import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, ownAddedRegressions } from '../scripts/chalko/harness.mjs';

/** A checks/added test written by an earlier repair round of the same task must not sit on the protected list: otherwise the agent cannot
 * repair its own failing test and can only report a blocker. A repair may edit a checks/added test that its own task added. It may not
 * delete it, and tests that existed when the task started stay protected. */
async function project(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-own-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  return root;
}
const OWN = 'checks/added/own.test.mjs',
  OLD = 'checks/added/old.test.mjs';
// A regression check fails while its file contains FAIL; every other check passes.
const result = (command, ok, output) => ({
  command,
  status: ok ? 'passed' : 'failed',
  exitCode: ok ? 0 : 1,
  output,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});
const executeCheck = root => async check => {
  const file = check.command?.at(-1);
  // Fail against the pre-repair snapshot so the added regression demonstrates the original defect.
  if (/[\\/]\.chalko[\\/]red-/.test(String(check.cwd)))
    return result(check.command, false, 'fails on the defect revision');
  if (String(file).startsWith('checks/added/')) {
    const body = await readFile(join(root, file), 'utf8').catch(() => '');
    return result(check.command, !body.includes('FAIL'), body.includes('FAIL') ? 'ERR_ACCESS_DENIED' : 'ok');
  }
  return result(check.command, true, 'ok');
};
const priorOf = o => {
  const m = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/);
  return m ? JSON.parse(m[1]) : [];
};
const review = o => {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: files,
      reviewedCriteria: [],
      findings: [],
      priorFindings: priorOf(o).map(f => ({
        id: f.id,
        status: 'resolved',
        evidence: f.path + ':1 inspected; reported defect no longer occurs',
      })),
    }),
  };
};
const wrongValue = o => {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: files,
      reviewedCriteria: [],
      findings: files.includes('app.js')
        ? [
            {
              title: 'Wrong value',
              severity: 'high',
              path: 'app.js',
              line: 1,
              expected: '43',
              actual: '42',
              reproduction: ['Read app.js'],
              evidence: ['42'],
            },
          ]
        : [],
    }),
  };
};
async function run(t, { files = {}, repairs, prepare = () => {} }) {
  const root = await project(t, files);
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 3,
    maxAgentCalls: 40,
  });
  prepare(state);
  const seen = [];
  let reviews = 0;
  await runTask(state, {
    executeCheck: executeCheck(root),
    invokeAgent: async o => {
      if (o.readOnly) return reviews++ === 0 ? wrongValue(o) : review(o);
      seen.push({ protectedPaths: o.protectedPaths, prompt: o.prompt });
      await repairs[seen.length - 1](root);
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  return { state, seen, root };
}
const fixApp = root => writeFile(join(root, 'app.js'), 'export const answer=43;\n');
test('a repair may fix a checks/added test that an earlier round of the same task added', async t => {
  const { state, seen, root } = await run(t, {
    repairs: [
      async root => {
        await fixApp(root);
        await mkdir(join(root, 'checks', 'added'), { recursive: true });
        await writeFile(join(root, OWN), '// FAIL: writes to the OS temp folder\n');
      },
      async root => {
        await writeFile(join(root, OWN), '// fixed: in memory\n');
      },
    ],
  });
  assert.ok(seen.length >= 2, 'a second repair ran for the failing own test');
  assert.ok(!seen[1].protectedPaths.includes(OWN), 'the own test is not read-only for the next repair');
  assert.match(
    seen[1].prompt,
    /added in earlier rounds \(editable[^\n]*never delete them[^\n]*\["checks\/added\/own\.test\.mjs"\]/,
    'the prompt names the editable own test and forbids deleting it',
  );
  assert.doesNotMatch(seen[0].prompt, /added in earlier rounds/, 'the first repair has no own tests yet');
  assert.notEqual(state.pendingMutation, true, 'editing the own test is not a protected mutation');
  assert.doesNotMatch(String(state.stopReason ?? ''), /changed or removed tests/);
  assert.equal(await readFile(join(root, OWN), 'utf8'), '// fixed: in memory\n');
});
test('a repair may not delete a checks/added test its own task added', async t => {
  const { state } = await run(t, {
    repairs: [
      async root => {
        await fixApp(root);
        await mkdir(join(root, 'checks', 'added'), { recursive: true });
        await writeFile(join(root, OWN), '// FAIL\n');
      },
      async root => {
        await rm(join(root, OWN));
      },
    ],
  });
  assert.equal(state.pendingMutation, true);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /changed or removed tests/);
});
test('a checks/added test that existed when the task started stays protected', async t => {
  const { state, seen } = await run(t, {
    files: { [OLD]: '// FAIL\n' },
    repairs: [
      async root => {
        await fixApp(root);
        await writeFile(join(root, OLD), '// edited\n');
      },
    ],
  });
  assert.ok(seen[0].protectedPaths.includes(OLD), 'a pre-existing added test is read-only');
  assert.equal(state.pendingMutation, true);
  assert.match(state.stopReason, /changed or removed tests/);
});
test('a checkpoint without a task-start baseline releases no added test', async t => {
  const { state, seen } = await run(t, {
    prepare: s => {
      delete s.protectedBaseline;
    },
    repairs: [
      async root => {
        await fixApp(root);
        await mkdir(join(root, 'checks', 'added'), { recursive: true });
        await writeFile(join(root, OWN), '// FAIL\n');
      },
      async root => {
        await writeFile(join(root, OWN), '// fixed\n');
      },
    ],
  });
  assert.ok(seen.length >= 2);
  assert.ok(seen[1].protectedPaths.includes(OWN), 'without a baseline the added test stays read-only');
  assert.equal(state.pendingMutation, true);
  assert.match(state.stopReason, /changed or removed tests/);
});
test("a test present at the start but not guarded then (over the isolated-test limit) is never the task's own", () => {
  const state = { protectedBaseline: { files: { 'package.json': 'h' }, addedTests: [OLD] } };
  assert.deepEqual(ownAddedRegressions(state, [OLD, OWN, 'package.json', 'src/a.test.mjs']), [OWN]);
  assert.deepEqual(ownAddedRegressions({}, [OWN]), [], 'no baseline: nothing released');
  assert.deepEqual(
    ownAddedRegressions({ protectedBaseline: { files: {} } }, [OWN]),
    [OWN],
    'a baseline saved before addedTests still knows guarded files',
  );
});
