// A regression test a repair adds must fail on the code before this task's repairs. These tests run the real check runner
// (node --permission) against the snapshot copy, so a test that passes everywhere is caught. Results are sealed records bound to the
// test content, a changed or unchecked own test blocks Verified, the first snapshot of the task is the defect code, an edited snapshot
// is not trusted, and packages in node_modules can be imported.
import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, statusReport, loadTask, saveTask } from '../scripts/chalko/harness.mjs';
import { runValidationCommand } from '../scripts/chalko/process.mjs';
import { loadEvidenceKey, sealTaskEvidence } from '../scripts/chalko/evidence-seal.mjs';

const REAL =
  'import { answer } from "../../app.js";\nif (answer !== 43) { console.error("answer is " + answer); process.exit(1); }\n';
const FAKE = '// checks nothing: passes on any code\n';
const TEST = 'checks/added/answer.test.mjs';
const red = (state, path = TEST) => (state.evidence ?? []).filter(e => e.checkId === 'red-before-green:' + path).at(-1);
async function project(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-red-green-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer = 42;\n');
  for (const [rel, body] of Object.entries(extra)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  return root;
}
const prior = o => {
  const m = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/);
  return m ? JSON.parse(m[1]) : [];
};
async function review(root, o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  const broken = (await readFile(join(root, 'app.js'), 'utf8')).includes('42');
  return {
    status: 'completed',
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: files,
      reviewedCriteria: [],
      findings:
        broken && files.includes('app.js')
          ? [
              {
                title: 'Wrong answer',
                severity: 'high',
                path: 'app.js',
                line: 1,
                expected: '43',
                actual: '42',
                reproduction: ['Read app.js'],
                evidence: ['app.js:1'],
              },
            ]
          : [],
      priorFindings: prior(o).map(f => ({
        id: f.id,
        status: broken ? 'unresolved' : 'resolved',
        evidence: broken ? 'app.js:1 still returns 42' : 'app.js:1 now returns expected value 43',
      })),
    }),
  };
}
async function run(t, repairs, { root, options = {}, executeCheck } = {}) {
  root ??= await project(t);
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 4,
    maxAgentCalls: 30,
    ...options,
  });
  const prompts = [];
  await runTask(state, {
    executeCheck,
    invokeAgent: async o => {
      if (o.readOnly) return review(root, o);
      prompts.push(o.prompt);
      const step = repairs[prompts.length - 1];
      if (step) await step(root);
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  return { root, state, prompts };
}
const fixApp = root => writeFile(join(root, 'app.js'), 'export const answer = 43;\n');
const addTest = body => async root => {
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  await writeFile(join(root, TEST), body);
};
const fixWithTest = body => async root => {
  await fixApp(root);
  await addTest(body)(root);
};

test('a test that fails on the defect and passes on the fix is accepted with a sealed record, and the snapshot copy is removed', async t => {
  const { root, state, prompts } = await run(t, [fixWithTest(REAL)]);
  assert.equal(prompts.length, 1);
  assert.equal(red(state).status, 'failed_before', JSON.stringify(red(state)));
  assert.match(red(state).seal, /\./, 'the record is sealed');
  assert.equal((await statusReport(state)).gate.status, 'Verified', state.stopReason);
  assert.deepEqual(
    (await readdir(join(root, '.chalko'))).filter(n => n.startsWith('red-')),
    [],
    'the temporary copy is gone',
  );
});

test('a baseline timeout cannot become a failing regression assertion', async t => {
  let baselineCalls = 0;
  const { state } = await run(t, [fixWithTest(REAL)], {
    executeCheck: check => {
      if (check.cwd.includes(`${join('.chalko', 'red-')}`)) {
        baselineCalls++;
        return { status: 'failed', exitCode: null, reason: 'Command timeout', output: '' };
      }
      return runValidationCommand(check);
    },
  });
  assert.equal(red(state).status, 'error');
  assert.match(red(state).reason, /Command timeout/);
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  assert.equal(baselineCalls, 1);
  state.status = 'pending';
  await runTask(state, { invokeAgent: request => review(state.root, request) });
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('an import that cannot load on the baseline does not demonstrate an assertion failure', async t => {
  const fixed = async root => {
    await writeFile(join(root, 'app.js'), 'export const answer = 43;\nexport const newName = 1;\n');
    await addTest('import { newName } from "../../app.js";\nvoid newName;\n')(root);
  };
  const { state } = await run(t, [fixed]);
  assert.equal(red(state).status, 'error');
  assert.match(red(state).reason, /could not load|before its assertion/i);
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('a dependency that exits before the test assertion does not establish a baseline failure', async t => {
  const root = await project(t, {
    'old-initialization.mjs': 'import {answer} from "./app.js"; if (answer === 42) process.exit(1);\n',
  });
  const { state } = await run(t, [fixWithTest('import "../../old-initialization.mjs";\n')], { root });
  assert.equal(red(state).status, 'error');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('an assertion failure in a node:test case is valid baseline evidence', async t => {
  const body =
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { answer } from "../../app.js";\ntest("public answer", () => assert.equal(answer, 43));\n';
  const { state } = await run(t, [fixWithTest(body)]);
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('an explicit exit code set by the test entry is valid baseline evidence', async t => {
  const body = 'import { answer } from "../../app.js";\nif (answer !== 43) process.exitCode = 1;\n';
  const { state } = await run(t, [fixWithTest(body)]);
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('a process exit code set during dependency initialization is not a test failure', async t => {
  const root = await project(t, {
    'initialization.mjs': 'import {answer} from "./app.js"; if (answer === 42) process.exitCode = 1;\n',
  });
  const body = 'import "../../initialization.mjs";\n';
  const { state } = await run(t, [fixWithTest(body)], { root });
  assert.equal(red(state).status, 'error');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('a node:test callback can explicitly throw an error to report the defect', async t => {
  const body =
    'import test from "node:test";\nimport { answer } from "../../app.js";\ntest("public answer", () => { if (answer !== 43) throw new Error("wrong answer"); });\n';
  const { state } = await run(t, [fixWithTest(body)]);
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('an assertion helper called by the test entry still reports an attributable failure', async t => {
  const root = await project(t, {
    'assertions.mjs':
      'import assert from "node:assert/strict"; export const assertAnswer = answer => assert.equal(answer, 43);\n',
  });
  const body =
    'import { answer } from "../../app.js";\nimport { assertAnswer } from "../../assertions.mjs";\nassertAnswer(answer);\n';
  const { state } = await run(t, [fixWithTest(body)], { root });
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('a blank crash in a node:test callback cannot establish baseline evidence', async t => {
  const body =
    'import test from "node:test";\nimport { answer } from "../../app.js";\ntest("public answer", () => { if (answer !== 43) throw new Error(); });\n';
  const { state } = await run(t, [fixWithTest(body)]);
  assert.equal(red(state).status, 'error');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('TODO assertions, including descendants of a TODO test, do not prove a regression', async t => {
  const body =
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { answer } from "../../app.js";\ntest("direct TODO", {todo:true}, () => assert.equal(answer, 43));\ntest("nested TODO", {todo:true}, async t => { await t.test("child", () => assert.equal(answer, 43)); });\n';
  const { state } = await run(t, [fixWithTest(body)]);
  assert.equal(red(state).status, 'passed_before');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('legacy sealed baseline failures require a fresh attributable execution', async t => {
  const { state } = await run(t, [fixWithTest(REAL)]);
  const record = red(state);
  const { baselineProtocol, ...legacy } = record;
  assert.ok(baselineProtocol);
  state.evidence[state.evidence.indexOf(record)] = sealTaskEvidence(await loadEvidenceKey(state.root), state, legacy);
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  state.status = 'pending';
  await runTask(state, { invokeAgent: request => review(state.root, request) });
  assert.equal(red(state).status, 'failed_before');
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

// The strengthened test is first written by repair 2, whose own snapshot already holds the fix (answer 43): failed_before shows that
// it was run on the task's first snapshot (answer 42).
test('a test that passes on the defect blocks Verified; one strengthening round fixes it', async t => {
  const { state, prompts } = await run(t, [fixWithTest(FAKE), addTest(REAL)]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Regression test strengthening/);
  assert.match(prompts[1], /checks\/added\/answer\.test\.mjs fail on the code before the fix/);
  assert.equal(red(state).status, 'failed_before');
  assert.equal(state.redStrengthen[TEST], 1);
  assert.equal((await statusReport(state)).gate.status, 'Verified', state.stopReason);
});

test('a fake-green test that is not strengthened keeps the task from Verified and is asked for only once, also after a resume', async t => {
  const { state, prompts } = await run(t, [fixWithTest(FAKE)]);
  assert.equal(prompts.length, 2, 'one strengthening round is asked for, not more');
  assert.equal(red(state).status, 'passed_before');
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(
    report.gate.reasons.some(r =>
      /passes on the code before its repair, so it does not show the fix: checks\/added\/answer\.test\.mjs/.test(r),
    ),
    JSON.stringify(report.gate.reasons),
  );
  state.status = 'pending';
  let asked = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return review(state.root, o);
      asked++;
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  assert.equal(asked, 0, 'no second strengthening round on resume');
});

test('an edit outside a repair, a deleted record or a forged one cannot clear the block; a resume checks the new content', async t => {
  const { root, state } = await run(t, [fixWithTest(FAKE)]);
  // A person or agent edits the fake test between runs: the old record no longer matches, so the gate blocks as unchecked.
  await writeFile(join(root, TEST), FAKE + '// edited\n');
  const loaded = await loadTask(root);
  const edited = await statusReport(loaded);
  assert.ok(
    edited.gate.reasons.some(r => /not checked against the code before this task's repairs.*answer\.test\.mjs/.test(r)),
    JSON.stringify(edited.gate.reasons),
  );
  // Removing the records does not help either.
  loaded.evidence = loaded.evidence.filter(e => !String(e.checkId).startsWith('red-before-green:'));
  await saveTask(loaded);
  assert.notEqual((await statusReport(await loadTask(root))).gate.status, 'Verified');
  // A forged accepted record without a valid seal is not accepted.
  const forged = await loadTask(root);
  const { createHash } = await import('node:crypto');
  // Bound to the current content, so only the missing seal can reject it.
  const currentHash = createHash('sha256')
    .update(await readFile(join(root, TEST)))
    .digest('hex');
  forged.evidence.push({
    checkId: 'red-before-green:' + TEST,
    kind: 'red-before-green',
    path: TEST,
    testHash: currentHash,
    status: 'failed_before',
    at: new Date().toISOString(),
  });
  await saveTask(forged);
  assert.ok(
    (await statusReport(await loadTask(root))).gate.reasons.some(r =>
      /not checked against the code before.*not sealed/.test(r),
    ),
  );
  // A resume runs the check on the new content, before anything else.
  const resumed = await loadTask(root);
  resumed.status = 'pending';
  await runTask(resumed, {
    invokeAgent: async o =>
      o.readOnly ? review(root, o) : { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' },
  });
  const fresh = red(resumed);
  assert.equal(fresh.testHash, resumed.manifest.fileHashes[TEST]);
  assert.equal(fresh.status, 'passed_before', 'the edited fake test still passes on the old code');
});

test('an edited snapshot is not trusted, and the test is reported as not checkable', async t => {
  const root = await project(t);
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 4,
    maxAgentCalls: 30,
  });
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return review(root, o);
      // The repair also rewrites the snapshot of the old code so the fake test would look red there.
      const snap = join(root, state.firstCheckpoint.path, 'files', 'app.js');
      await writeFile(snap, 'throw new Error("edited snapshot");\n');
      await fixWithTest(FAKE)(root);
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  assert.equal(red(state).status, 'unavailable', JSON.stringify(red(state)));
  assert.match(red(state).reason, /snapshot of the code before the repairs changed/);
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('a test may import a package from node_modules on the snapshot copy', async t => {
  const root = await project(t, {
    'node_modules/answer-check/package.json': JSON.stringify({
      name: 'answer-check',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/answer-check/index.js': 'export const expected = 43;\n',
  });
  const body =
    'import { expected } from "answer-check";\nimport { answer } from "../../app.js";\nif (answer !== expected) process.exit(1);\n';
  const { state } = await run(t, [fixWithTest(body)], { root });
  assert.equal(
    red(state).status,
    'failed_before',
    'the package resolved; the assertion, not a missing module, failed on the old code: ' + JSON.stringify(red(state)),
  );
  const { state: s2 } = await run(
    t,
    [fixWithTest('import { expected } from "answer-check";\nif (expected !== 43) process.exit(1);\n')],
    {
      root: await project(t, {
        'node_modules/answer-check/package.json': JSON.stringify({
          name: 'answer-check',
          type: 'module',
          exports: './index.js',
        }),
        'node_modules/answer-check/index.js': 'export const expected = 43;\n',
      }),
    },
  );
  assert.equal(
    red(s2).status,
    'passed_before',
    'a test that only checks the package is caught, not hidden by a module error',
  );
});

test('a strengthening round that changes product code stops for a person', async t => {
  const { state } = await run(t, [
    fixWithTest(FAKE),
    async root => {
      await addTest(REAL)(root);
      await writeFile(join(root, 'app.js'), 'export const answer = 43; // touched\n');
    },
  ]);
  assert.equal(state.status, 'blocked');
  assert.match(
    state.stopReason,
    /Regression test strengthening changed 1 file\(s\) other than the listed tests \(app\.js\)/,
  );
});

test('without trusted checks no snapshot test is run and no evidence round starts', async t => {
  const root = await project(t);
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    repairStrategy: 'native',
    trustChecks: false,
    concurrency: 1,
    maxIterations: 2,
    maxAgentCalls: 10,
  });
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return review(root, o);
      await fixWithTest(FAKE)(root);
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  assert.equal(red(state), undefined);
});
