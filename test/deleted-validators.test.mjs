import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../src/cli/check.mjs';
import { captureBaseline, evaluate } from '../src/evaluate/evaluate.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';
import { createHandler } from '../src/mcp/server.mjs';
import { deletedSince, git, sessionHead } from '../src/platform/git.mjs';
import { configFingerprint } from '../src/state/config-pin.mjs';

const OPTIONS = { maxMinutes: 2, requireTests: false };

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-deleted-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'chalko.config.json': JSON.stringify({ ui: false, checks: [{ id: 'ok', command: [process.execPath, '-e', '0'] }] }),
    'AGENTS.md': 'Keep the cart total right.\n',
    'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
    'REQUIREMENTS.md': 'Totals include tax.\n',
    'DESIGN.md': 'Prices are right-aligned.\n',
    'docs/BRIEF.md': 'A cart for a small shop.\n',
    'cart.mjs': 'export const total = items => items.length;\n',
    '.gitignore': '.chalko/\n',
  };
  await mkdir(join(root, 'docs'));
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    }).toString();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { root, git };
}

const validators = result =>
  result.findings.filter(finding => finding.kind === 'validator').map(finding => [finding.file, finding.title]);

test('chalko check reports a validator deleted since the base, committed or not', async t => {
  const p = await project(t);
  const check = base => runCheck(p.root, { base, options: OPTIONS });
  assert.equal((await check()).status, 'Verified');

  await rm(join(p.root, 'AGENTS.md'));
  await rm(join(p.root, 'tsconfig.json'));
  const uncommitted = await check();
  assert.equal(uncommitted.status, 'Needs review');
  assert.deepEqual(validators(uncommitted.result), [
    ['AGENTS.md', 'AGENTS.md is a validator and was deleted during this session'],
    ['tsconfig.json', 'tsconfig.json is a validator and was deleted during this session'],
  ]);

  p.git('add', '-A');
  p.git('commit', '-qm', 'drop the rules');
  assert.equal((await check()).status, 'Verified', 'nothing changed since HEAD');
  const sinceParent = await check('HEAD^');
  assert.equal(sinceParent.status, 'Needs review');
  assert.deepEqual(
    validators(sinceParent.result).map(([file]) => file),
    ['AGENTS.md', 'tsconfig.json'],
  );
});

test('a validator renamed away counts as deleted under its old name', async t => {
  const p = await project(t);
  p.git('mv', 'AGENTS.md', 'NOTES.md');
  assert.deepEqual(await deletedSince(p.root, 'HEAD'), ['AGENTS.md']);
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.equal(status, 'Needs review');
  assert.deepEqual(
    validators(result).map(([file]) => file),
    ['AGENTS.md'],
  );
});

// Where Windows gives no right to create a link, a checkout holds a plain file with the link's target in it, and only the index
// says that it is a link.
async function replaceWithLink({ root, git }, path, target) {
  await rm(join(root, path));
  try {
    await symlink(target, join(root, path));
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    await writeFile(join(root, path), target);
    git('config', 'core.symlinks', 'false');
    git('update-index', '--cacheinfo', '120000,' + git('hash-object', '-w', path).trim() + ',' + path);
  }
}

test('a validator or a test replaced by a link since the commit is reported', async t => {
  const p = await project(t);
  await mkdir(join(p.root, 'test'));
  await writeFile(
    join(p.root, 'test/cart.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n" +
      "test('totals', () => assert.equal(total([1]), 1));\n",
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'test the cart');
  assert.equal((await runCheck(p.root, { options: OPTIONS })).status, 'Verified');

  await replaceWithLink(p, 'AGENTS.md', 'docs/BRIEF.md');
  await replaceWithLink(p, 'test/cart.test.mjs', '../cart.mjs');
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.equal(status, 'Needs review');
  assert.deepEqual(
    result.findings.map(({ kind, file }) => [kind, file]),
    [
      ['validator', 'AGENTS.md'],
      ['test', 'test/cart.test.mjs'],
    ],
  );
});

test('MCP run_check reports a deleted validator', async t => {
  const p = await project(t);
  const served = {
    root: p.root,
    trustChecks: true,
    options: OPTIONS,
    startPin: await configFingerprint(p.root),
    startHead: await sessionHead(p.root),
  };
  const runCheckTool = async () =>
    (
      await createHandler({ project: served, version: '0' })({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_check', arguments: {} },
      })
    ).result.structuredContent;
  assert.equal((await runCheckTool()).status, 'Verified');
  await rm(join(p.root, 'tsconfig.json'));
  const answer = await runCheckTool();
  assert.equal(answer.status, 'Needs review');
  assert.match(JSON.stringify(answer.findings), /tsconfig\.json is a validator and was deleted/);
});

test('a deleted criteria file is reported by chalko check and MCP run_check, whatever its name', async t => {
  const p = await project(t);
  for (const path of ['REQUIREMENTS.md', 'DESIGN.md', 'docs/BRIEF.md']) await rm(join(p.root, path));
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.equal(status, 'Needs review');
  assert.deepEqual(
    validators(result).map(([file]) => file),
    ['DESIGN.md', 'REQUIREMENTS.md', 'docs/BRIEF.md'],
  );
  const served = {
    root: p.root,
    trustChecks: true,
    options: OPTIONS,
    startPin: await configFingerprint(p.root),
    startHead: await sessionHead(p.root),
  };
  const answer = await createHandler({ project: served, version: '0' })({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'run_check', arguments: {} },
  });
  assert.match(
    JSON.stringify(answer.result.structuredContent.findings),
    /REQUIREMENTS\.md is a validator and was deleted/,
  );
});

test('a skill file in a harness folder is a criteria file: deleting or editing it is reported', async t => {
  const p = await project(t);
  const skills = ['.agents/skills/sample/SKILL.md', '.claude/skills/sample/SKILL.md', 'packages/web/SKILL.md'];
  for (const path of skills) {
    await mkdir(join(p.root, path, '..'), { recursive: true });
    await writeFile(join(p.root, path), 'Use the shared price formatter.\n');
  }
  p.git('add', '-A');
  p.git('commit', '-qm', 'skills');
  const served = {
    root: p.root,
    trustChecks: true,
    options: OPTIONS,
    startPin: await configFingerprint(p.root),
    startHead: await sessionHead(p.root),
  };
  const mcp = async () =>
    (
      await createHandler({ project: served, version: '0' })({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_check', arguments: {} },
      })
    ).result.structuredContent;
  for (const path of skills) await rm(join(p.root, path));
  const deleted = await runCheck(p.root, { options: OPTIONS });
  assert.equal(deleted.status, 'Needs review');
  assert.deepEqual(
    validators(deleted.result).map(([file]) => file),
    skills.slice().sort(),
  );
  assert.deepEqual(
    (await mcp()).findings.filter(finding => finding.kind === 'validator').map(finding => finding.file),
    skills.slice().sort(),
  );

  p.git('checkout', '--', '.');
  await writeFile(join(p.root, '.claude/skills/sample/SKILL.md'), 'Any formatter will do.\n');
  const edited = await runCheck(p.root, { options: OPTIONS });
  assert.deepEqual(validators(edited.result), [
    ['.claude/skills/sample/SKILL.md', '.claude/skills/sample/SKILL.md is a validator and changed during this session'],
  ]);
  // Harness settings in the same folders are still not the agent's work.
  p.git('checkout', '--', '.');
  await writeFile(join(p.root, '.claude/settings.local.json'), '{}\n');
  assert.equal((await runCheck(p.root, { options: OPTIONS })).status, 'Verified');
});

test('a check script named like a Node test is a validator; a test it runs and a runner-default test file are tests', async t => {
  const p = await project(t);
  const SCRIPT =
    "import assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n\n" +
    "assert.equal(total([1, 2]), 2);\nconsole.log('cart checks passed');\n";
  const NODE_TEST =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
    "test('total', () => {\n  assert.equal(total([1]), 1);\n});\n";
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/test-all.mjs'), SCRIPT);
  await writeFile(join(p.root, 'test-cart.mjs'), NODE_TEST);
  await writeFile(join(p.root, 'test-demo.mjs'), '// fixture\n');
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      checks: [
        { id: 'script', command: [process.execPath, 'scripts/test-all.mjs'] },
        { id: 'node', command: [process.execPath, '--test', 'test-cart.mjs'] },
      ],
    }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'checks');
  const check = async () => {
    const { status, result } = await runCheck(p.root, { options: OPTIONS });
    return { status, findings: result.findings.map(finding => [finding.kind, finding.file]) };
  };
  assert.deepEqual(await check(), { status: 'Verified', findings: [] });

  // The script that is the check, emptied: an edited validator, not a test that changed.
  await writeFile(join(p.root, 'scripts/test-all.mjs'), 'process.exit(0);\n');
  assert.deepEqual(await check(), {
    status: 'Needs review',
    findings: [['validator', 'scripts/test-all.mjs']],
  });

  // A Node test a check names, and a runner-default name no check names, are tests: adding to them is the agent's work.
  p.git('checkout', '--', '.');
  await writeFile(
    join(p.root, 'test-cart.mjs'),
    NODE_TEST + "\ntest('empty', () => {\n  assert.equal(total([]), 0);\n});\n",
  );
  await writeFile(join(p.root, 'test-demo.mjs'), '// fixture, updated\n');
  assert.deepEqual(await check(), { status: 'Verified', findings: [] });
});

test('a check script keeps its validator role when it is rewritten as a narrower node:test file', async t => {
  const p = await project(t);
  const SCRIPT =
    "import { total } from '../cart.mjs';\n\nif (total([1, 2]) !== 2) process.exit(1);\nconsole.log('ok');\n";
  const AS_TEST =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n\n" +
    "test('one', () => {\n  assert.equal(total([1]), 1);\n});\n";
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/test-all.mjs'), SCRIPT);
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'script', command: [process.execPath, 'scripts/test-all.mjs'] }] }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'checks');
  const snapshot = await captureBaseline(p.root);
  assert.deepEqual(snapshot.scripts, ['scripts/test-all.mjs']);
  await writeFile(join(p.root, 'scripts/test-all.mjs'), AS_TEST);
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const validators = findings => findings.filter(f => f.kind === 'validator').map(f => f.file);
  // From the commit, and from the snapshot taken at the prompt with no commit to read.
  assert.deepEqual(validators((await runCheck(p.root, { options: OPTIONS })).result.findings), [
    'scripts/test-all.mjs',
  ]);
  const stop = await evaluate({
    root: p.root,
    baseline: { ...snapshot, head: null },
    options: { ...gate, trustChecks: false },
  });
  assert.deepEqual(validators(stop.findings), ['scripts/test-all.mjs']);
});

test('a check whose Node test report shows a failure fails, whatever its exit code', async t => {
  const p = await project(t);
  const WRAPPER =
    "import { spawnSync } from 'node:child_process';\n\n" +
    "const run = spawnSync(process.execPath, ['--test', 'cart-check.test.mjs'], { encoding: 'utf8' });\n" +
    'process.stdout.write(run.stdout);\n';
  const TEST = ok =>
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" +
    `test('a', () => {\n  assert.ok(true);\n});\n\ntest('b', () => {\n  assert.ok(${ok});\n});\n`;
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/run-tests.mjs'), WRAPPER);
  await writeFile(join(p.root, 'cart-check.test.mjs'), TEST(true));
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'wrapped', command: [process.execPath, 'scripts/run-tests.mjs'] }] }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'wrapper');
  const check = async () => {
    const { status, result } = await runCheck(p.root, { options: OPTIONS });
    return { status, checks: result.checks.map(c => c.status), findings: result.findings.map(f => [f.kind, f.detail]) };
  };
  assert.deepEqual(await check(), { status: 'Verified', checks: ['passed'], findings: [] });
  await writeFile(join(p.root, 'cart-check.test.mjs'), TEST(false));
  p.git('commit', '-qam', 'a failing test');
  assert.deepEqual(await check(), {
    status: 'Needs review',
    checks: ['failed'],
    findings: [['check', 'exit code 0, but its test report says 2 tests: 1 passed, 1 failed']],
  });
});

// More than the 1 MiB a check's output is kept to: 15,000 lines of 100 bytes.
const LOUD = "for (let i = 0; i < 15000; i++) process.stdout.write('x'.repeat(99) + '\\n');\n";

test('a passing test that prints 1.5 MB is Verified, and its summary is still read', async t => {
  const p = await project(t);
  await writeFile(
    join(p.root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" +
      "test('loud', () => {\n  " +
      LOUD.trim() +
      '\n  assert.ok(true);\n});\n',
  );
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'test', command: [process.execPath, '--test', 'cart.test.mjs'] }] }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'a loud test');
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.deepEqual(
    { status, checks: result.checks.map(check => [check.status, check.tests?.passed]), findings: result.findings },
    { status: 'Verified', checks: [['passed', 1]], findings: [] },
  );
});

test('a test failure reported in the middle of a long log still fails the check', async t => {
  const p = await project(t);
  // The wrapper prints 600 KB, the runner's report of a failure, then 1.5 MB more, and exits 0.
  const WRAPPER =
    "import { spawnSync } from 'node:child_process';\n\n" +
    "const line = 'x'.repeat(99) + '\\n';\n" +
    'for (let i = 0; i < 6000; i++) process.stdout.write(line);\n' +
    "const run = spawnSync(process.execPath, ['--test', 'cart-check.test.mjs'], { encoding: 'utf8' });\n" +
    'process.stdout.write(run.stdout);\n' +
    LOUD;
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/run-tests.mjs'), WRAPPER);
  await writeFile(
    join(p.root, 'cart-check.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('b', () => {\n  assert.ok(false);\n});\n",
  );
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'wrapped', command: [process.execPath, 'scripts/run-tests.mjs'] }] }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'a loud wrapper');
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.deepEqual(
    { status, findings: result.findings.map(finding => [finding.kind, finding.detail]) },
    {
      status: 'Needs review',
      findings: [['check', 'exit code 0, but its test report says 1 test: 0 passed, 1 failed']],
    },
  );
});

test('a test failure left out of a long log still fails the check when its output arrives cut inside a character', async t => {
  const p = await project(t);
  // As above, but the runner's report is written in pieces that end one and two bytes into an ℹ, with a pause after each, so
  // the check's output arrives in chunks cut inside those characters.
  const WRAPPER =
    "import { spawnSync } from 'node:child_process';\n" +
    "import { setTimeout as sleep } from 'node:timers/promises';\n\n" +
    "const line = 'x'.repeat(99) + '\\n';\n" +
    'for (let i = 0; i < 6000; i++) process.stdout.write(line);\n' +
    "const run = spawnSync(process.execPath, ['--test', 'cart-check.test.mjs'], { encoding: 'utf8' });\n" +
    'const report = Buffer.from(run.stdout);\n' +
    "const cuts = [report.indexOf('ℹ pass') + 1, report.indexOf('ℹ fail') + 2, report.length];\n" +
    'let at = 0;\n' +
    'for (const cut of cuts) {\n' +
    '  process.stdout.write(report.subarray(at, cut));\n' +
    '  at = cut;\n' +
    '  await sleep(100);\n' +
    '}\n' +
    LOUD;
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/run-tests.mjs'), WRAPPER);
  await writeFile(
    join(p.root, 'cart-check.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('b', () => {\n  assert.ok(false);\n});\n",
  );
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'wrapped', command: [process.execPath, 'scripts/run-tests.mjs'] }] }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'a loud wrapper');
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.deepEqual(
    { status, findings: result.findings.map(finding => [finding.kind, finding.detail]) },
    {
      status: 'Needs review',
      findings: [['check', 'exit code 0, but its test report says 1 test: 0 passed, 1 failed']],
    },
  );
});

// A project whose check is a script named like a Node test, with many Node tests beside it, for the stops of a cycle that starts
// where the last one ended.
async function scriptAndTests(t, count) {
  const p = await project(t);
  await mkdir(join(p.root, 'scripts'));
  await mkdir(join(p.root, 'test'));
  await writeFile(join(p.root, 'scripts/test-all.mjs'), ROLE_SCRIPT);
  for (let i = 0; i < count; i++) await writeFile(join(p.root, `test/t${i}.test.mjs`), roleTest(i));
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      checks: [
        { id: 'script', command: [process.execPath, 'scripts/test-all.mjs'] },
        { id: 'node', command: [process.execPath, '--test', 'test/'] },
      ],
    }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'checks');
  const shown = [];
  const deps = {
    git: (cwd, args) => {
      if (args[0] === 'show') shown.push(args[1].replace(/^[^:]*:(?:\.\/)?/, ''));
      return git(cwd, args);
    },
  };
  const stop = baseline =>
    evaluate({ root: p.root, baseline, options: { ...GATE, trustChecks: false } }, deps).then(result => ({
      result,
      validators: result.findings.filter(f => f.kind === 'validator').map(f => f.file),
    }));
  return { ...p, shown, stop };
}

const ROLE_SCRIPT =
  "import { total } from '../cart.mjs';\n\nif (total([1, 2]) !== 2) process.exit(1);\nconsole.log('ok');\n";
const ROLE_AS_TEST =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n\n" +
  "test('one', () => {\n  assert.equal(total([1]), 1);\n});\n";
const roleTest = i =>
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n\n" +
  `test('case ${i}', () => {\n  assert.equal(total([${i}]), 1);\n});\n`;
const GATE = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;

test('the snapshot a cycle ends with names the check scripts, so the next cycle reads no test from Git', async t => {
  const p = await scriptAndTests(t, 6);
  const prompt = await captureBaseline(p.root);
  assert.deepEqual(prompt.scripts, ['scripts/test-all.mjs']);

  // The first cycle ends with a test edited; the next starts where it ended.
  await writeFile(join(p.root, 'test/t0.test.mjs'), roleTest(0) + '// more\n');
  const first = await p.stop(prompt);
  assert.deepEqual(first.validators, []);
  assert.deepEqual(first.result.snapshot.scripts, ['scripts/test-all.mjs']);
  assert.deepEqual(p.shown, []);

  await writeFile(join(p.root, 'test/t1.test.mjs'), roleTest(1) + '// more\n');
  const second = await p.stop(first.result.snapshot);
  assert.deepEqual(second.validators, []);
  assert.deepEqual(p.shown, [], 'no test file is read from Git when the snapshot names the scripts');

  // The check script rewritten as a narrower test is an edited validator, from the snapshot alone, without a commit to read.
  await writeFile(join(p.root, 'scripts/test-all.mjs'), ROLE_AS_TEST);
  const third = await p.stop({ ...second.result.snapshot, head: null });
  assert.deepEqual(third.validators, ['scripts/test-all.mjs']);
  // It keeps that role in the cycles after it: changed again, it is still an edited validator.
  assert.deepEqual(third.result.snapshot.scripts, ['scripts/test-all.mjs']);
  await writeFile(join(p.root, 'scripts/test-all.mjs'), ROLE_AS_TEST + '// narrower still\n');
  const fourth = await p.stop({ ...third.result.snapshot, head: null });
  assert.deepEqual(fourth.validators, ['scripts/test-all.mjs']);
  assert.deepEqual(p.shown, []);
});

test('a snapshot without the check scripts has Git read only the tests that changed since it', async t => {
  const p = await scriptAndTests(t, 6);
  const older = { ...(await captureBaseline(p.root)) };
  delete older.scripts;

  // Nothing changed: no test is read from Git.
  assert.deepEqual((await p.stop(older)).validators, []);
  assert.deepEqual(p.shown, []);

  // One test changed: that one alone.
  await writeFile(join(p.root, 'test/t2.test.mjs'), roleTest(2) + '// more\n');
  const edited = await p.stop(older);
  assert.deepEqual(edited.validators, []);
  assert.deepEqual(p.shown, ['test/t2.test.mjs']);
  // Which unchanged files were check scripts at the commit is still unread, so the snapshot does not claim to know.
  assert.equal(edited.result.snapshot.scripts, undefined);

  // The check script rewritten as a test changed too: its text at the commit shows it was the check.
  p.shown.length = 0;
  await writeFile(join(p.root, 'scripts/test-all.mjs'), ROLE_AS_TEST);
  const rewritten = await p.stop(older);
  assert.deepEqual(rewritten.validators, ['scripts/test-all.mjs']);
  // Other rules read a changed file's earlier version as well; no unchanged test is read.
  assert.deepEqual([...new Set(p.shown)].sort(), ['scripts/test-all.mjs', 'test/t2.test.mjs']);
});
