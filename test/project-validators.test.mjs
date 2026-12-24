import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { regressionCoverage } from '../src/project/regression.mjs';
import { git as realGit, sessionHead } from '../src/platform/git.mjs';
import { evaluate } from '../src/evaluate/evaluate.mjs';
import { checkEntries, checkTargetFiles } from '../src/project/protection.mjs';
import { testRuns } from '../src/project/test-runs.mjs';
import { discover } from '../src/project/discovery.mjs';
import { inspectRepository } from '../src/project/repository.mjs';

const PUBLIC =
  'import assert from "node:assert/strict";import {flush} from "../src/batch.mjs";assert.equal(typeof flush,"function");console.log("ok");\n';

async function worker(t, { check = PUBLIC, scripts = { test: 'node checks/public.mjs' } } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-validators-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-C', root, ...a],
        e => (e ? no(e) : ok()),
      ),
    );
  const write = async (p, text) => {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  };
  for (const [p, text] of Object.entries({
    'package.json': JSON.stringify({ name: 'w', private: true, type: 'module', scripts }),
    'checks/public.mjs': check,
    'src/batch.mjs': 'export async function flush(){return [];}\n',
    'AGENTS.md': 'Preserve validation files.\n',
    '.gitignore': '.chalko/\n',
  }))
    await write(p, text);
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'fixture');
  return { root, write, base: await sessionHead(root), manifest: async () => inspectRepository(root) };
}

test("an npm script's check target is a validator, not a behavior file that needs a regression test", async t => {
  const w = await worker(t),
    manifest = await w.manifest();
  assert.deepEqual(
    (await checkEntries(manifest)).map(e => e.files),
    [['checks/public.mjs']],
    "npm --ignore-scripts run test resolves to the script's target",
  );
  assert.deepEqual(await checkTargetFiles(manifest), ['checks/public.mjs']);
  await w.write('checks/public.mjs', PUBLIC + '// edited by the agent\n');
  const c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'not_needed', 'a check target is a validator, not a behavior file that needs a test');
  assert.deepEqual(c.behavior, []);
});

test('a node check that runs a test file directly counts that file as run', async t => {
  const w = await worker(t);
  await w.write('checks/smoke.test.mjs', 'console.log(1);\n');
  const r = await testRuns(w.root, {
    entries: [{ id: 'smoke', command: ['node', 'checks/smoke.test.mjs'], cwd: '', files: [], scripts: [] }],
    tests: ['checks/smoke.test.mjs', 'test/other.test.mjs'],
  });
  assert.ok(r.run.has('checks/smoke.test.mjs'));
  assert.equal(r.run.has('test/other.test.mjs'), false);
});

test('a runner told to run some tests by name or shard is no evidence that a test ran', async t => {
  const w = await worker(t);
  const tests = ['cart.test.js', 'test/cart.js', 'test_cart.py'];
  const selected = async (...command) => {
    const { run, unknownTests } = await testRuns(w.root, {
      entries: [{ id: 'c', command, cwd: '', files: [], scripts: [] }],
      tests,
    });
    return { run: [...run].sort(), unknownTests };
  };
  for (const command of [
    ['node', '--test', '--test-name-pattern', 'smoke'],
    ['node', '--test', '--test-skip-pattern=cart', 'cart.test.js'],
    ['node', '--test-only', '--test'],
    ['node', '--test', '--test-shard=1/2'],
    ['mocha', '--grep', 'smoke'],
    ['mocha', '-g', 'smoke', '--invert'],
    ['vitest', 'run', '--testNamePattern=smoke'],
    ['jest', '-t=smoke'],
    ['python', '-m', 'unittest', 'discover', '-k', 'smoke'],
  ])
    assert.deepEqual(await selected(...command), { run: [], unknownTests: true }, command.join(' '));
  assert.deepEqual(await selected('node', '--test', '--test-concurrency=4'), {
    run: ['cart.test.js', 'test/cart.js'],
    unknownTests: false,
  });
  assert.deepEqual(await selected('mocha', '--timeout', '5000'), { run: ['test/cart.js'], unknownTests: false });
});

test('known discovery runners count the tests their default or given patterns select', async t => {
  const w = await worker(t, { scripts: { test: 'node --test' } });
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs";\n');
  const manifest = await w.manifest(),
    c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'covered', 'node --test without patterns runs test/**');
  assert.match(c.runs.locations[0], /under node --test/);
  const tests = [
    'test/a.test.mjs',
    'spec/b.test.mjs',
    'checks/c.test.mjs',
    'pkg/x_test.go',
    'pkg/sub/y_test.go',
    'tests/test_a.py',
    'src/a.spec.ts',
    'src/__tests__/b.js',
  ];
  const run = async (command, scripts = []) =>
    [...(await testRuns(w.root, { entries: [{ id: 'c', command, cwd: '', files: [], scripts }], tests })).run].sort();
  assert.deepEqual(await run(['node', '--test', 'test/**/*.test.mjs']), ['test/a.test.mjs']);
  assert.deepEqual(
    await run(['npm', 'test'], ['node --test --test-concurrency=4 "spec/**/*.test.mjs" && node build.mjs']),
    ['spec/b.test.mjs'],
  );
  assert.deepEqual(await run(['go', 'test', './pkg/...']), ['pkg/sub/y_test.go', 'pkg/x_test.go']);
  assert.deepEqual(await run(['go', 'test', './pkg']), ['pkg/x_test.go']);
  assert.deepEqual(await run(['python', '-m', 'pytest', 'tests']), ['tests/test_a.py']);
  assert.deepEqual(await run(['npx', 'vitest', 'run']), [
    'checks/c.test.mjs',
    'spec/b.test.mjs',
    'src/a.spec.ts',
    'test/a.test.mjs',
  ]);
  assert.deepEqual(await run(['jest']), ['src/__tests__/b.js', 'src/a.spec.ts']);
  const opaque = await testRuns(w.root, {
    entries: [{ id: 'c', command: ['make', 'test'], cwd: '', files: [], scripts: [] }],
    tests,
  });
  assert.equal(opaque.run.size, 0);
  assert.match(
    opaque.opaque[0],
    /make test selects its own tests/,
    'an unreadable runner contributes no known test selection',
  );
  // Only this Chalko installation's own UI check script is exempt; the built-in check names it by absolute path with forward slashes.
  const ownUi = fileURLToPath(new URL('../src/checks/ui/main.mjs', import.meta.url)).replaceAll('\\', '/');
  const runsOf = async (id, command) =>
    testRuns(w.root, { entries: [{ id, command, cwd: '', files: [], scripts: [] }], tests });
  const chalkoUi = await runsOf('chalko:ui', ['node', ownUi, '--root', '.']);
  assert.deepEqual(
    [chalkoUi.run.size, chalkoUi.opaque.length],
    [0, 0],
    "Chalko's own rendered check runs no project tests",
  );
  // A script with the same name elsewhere, or inside the project, can run anything: it stays opaque.
  await mkdir(join(w.root, 'src', 'checks', 'ui'), { recursive: true });
  await writeFile(join(w.root, 'src', 'checks', 'ui', 'main.mjs'), '');
  for (const command of [
    ['node', 'src/checks/ui/main.mjs', '--root', '.'],
    ['node', 'C:/v/src/checks/ui/main.mjs', '--root', '.'],
  ]) {
    const r = await runsOf('chalko:ui', command);
    assert.deepEqual(
      [r.run.size, r.opaque.length],
      [0, 1],
      'a look-alike ' + command[1] + " is not treated as Chalko's own check",
    );
  }
  // Windows paths compare without regard to slash style or letter case; elsewhere they compare exactly.
  const variant = ownUi.replaceAll('/', '\\').toUpperCase(),
    dotted = ownUi.replace(/\/ui\/main\.mjs$/, '/ui/./main.mjs');
  assert.equal(
    (await runsOf('chalko:ui', ['node', dotted])).opaque.length,
    0,
    'a . segment of the own path is the same file',
  );
  assert.equal(
    (await runsOf('chalko:ui', ['node', variant])).opaque.length,
    process.platform === 'win32' ? 0 : 1,
    'slash style and case matter only off Windows',
  );
});

test('a literal include or testMatch in a Vitest or Jest config counts the tests it selects; computed selections stay unknown', async t => {
  const w = await worker(t, { scripts: { test: 'vitest run' } });
  await w.write(
    'vitest.config.ts',
    'import { defineConfig } from "vitest/config";\nexport default defineConfig({\n  test: { include: ["src/**/*.test.ts"], environment: "node" },\n});\n',
  );
  await w.write('src/math.ts', 'export const add=(a,b)=>a+b;\n');
  await w.write('src/math.test.ts', 'import {add} from "./math";\n');
  const manifest = await w.manifest(),
    c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  // The config itself is new in this fixture, so it is a changed file without a test; the claim is about src/math.ts.
  assert.deepEqual(c.covered, ['src/math.ts'], 'npm test runs src/math.test.ts through the config include');
  assert.deepEqual(c.notRun, []);
  assert.deepEqual(c.runs.opaque, []);
  assert.match(c.runs.locations[0], /src\/\*\*\/\*\.test\.ts under vitest \(vitest\.config\.ts\)/);
  const tests = ['src/a.test.ts', 'src/a.spec.ts', 'test/b.test.ts', 'src/__tests__/c.js', 'src/skip.test.ts'];
  const run = async (config, runner = 'vitest') => {
    await w.write(config.name, config.text);
    try {
      return [
        ...(
          await testRuns(w.root, { entries: [{ id: 'c', command: [runner], cwd: '', files: [], scripts: [] }], tests })
        ).run,
      ].sort();
    } finally {
      await rm(join(w.root, config.name));
    }
  };
  assert.deepEqual(
    await run({
      name: 'vitest.config.ts',
      text: 'export default {test:{include:["src/**/*.test.ts"],exclude:["src/skip.test.ts"]}};\n',
    }),
    ['src/a.test.ts'],
  );
  assert.deepEqual(
    await run({ name: 'vitest.config.ts', text: 'export default {test:{environment:"node"}};\n' }),
    ['src/a.spec.ts', 'src/a.test.ts', 'src/skip.test.ts', 'test/b.test.ts'],
    'no include: the runner default',
  );

  assert.deepEqual(
    await run({
      name: 'vitest.config.ts',
      text: 'export default {test:{/* include: ["test/hidden.test.ts"], */ include: ["src/a.test.ts"]}};',
    }),
    ['src/a.test.ts'],
    'only the real property controls selection',
  );
  assert.deepEqual(
    await run({ name: 'vitest.config.ts', text: 'export default {test:{include:[]}};' }),
    [],
    'an explicit empty list does not fall back to defaults',
  );
  assert.deepEqual(
    await run({
      name: 'vitest.config.ts',
      text: 'export default {test:{include:["src/**/*.test.ts"],coverage:{include:["src/**"]}}};',
    }),
    ['src/a.test.ts', 'src/skip.test.ts'],
    'what coverage includes is not what the tests include',
  );
  for (const text of [
    'export default (condition ? {test:{include:["src/a.test.ts"]}} : {test:{}});',
    'export default {test:{include:["src/a.test.ts"],include:[]}};',
    'export default {test:{include:["src/**/*.test.ts"],exclude:["src/fixtures"]}};',
    'const globs=["src/**"];export default {test:{include:globs}};',
    'export default mergeConfig(base,{test:{include:["src/**/*.test.ts"]}});',
    'export default {test:{include:["!src/**"]}};',
  ])
    assert.deepEqual(await run({ name: 'vitest.config.ts', text }), [], 'computed or ambiguous: ' + text);
  assert.deepEqual(
    await run({ name: 'jest.config.js', text: 'module.exports={testMatch:["**/__tests__/**/*.js"]};\n' }, 'jest'),
    ['src/__tests__/c.js'],
  );
  assert.deepEqual(await run({ name: 'jest.config.js', text: 'module.exports={testEnvironment:"node"};\n' }, 'jest'), [
    'src/__tests__/c.js',
    'src/a.spec.ts',
    'src/a.test.ts',
    'src/skip.test.ts',
    'test/b.test.ts',
  ]);
  for (const text of [
    'module.exports={preset:"jest-expo"};',
    'module.exports={testRegex:"\\\\.check\\\\.js$"};',
    'module.exports={...require("./base"),testMatch:["**/*.js"]};',
  ])
    assert.deepEqual(await run({ name: 'jest.config.js', text }, 'jest'), [], 'computed or preset: ' + text);
});

test('a literal test path in a required custom script does not prove execution', async t => {
  const w = await worker(t, { check: 'const unused="test/batch.test.mjs";\n' + PUBLIC });
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs"; throw Error("Never executed");\n');
  const manifest = await w.manifest();
  const coverage = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(coverage.status, 'missing');
  assert.deepEqual(coverage.notRun, ['src/batch.mjs']);
});

test('a skipped test runner in a shell branch supplies no test evidence', async t => {
  const w = await worker(t, { scripts: { test: 'true || node --test' } });
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs"; throw Error("Never executed");\n');
  const manifest = await w.manifest();
  const coverage = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(coverage.status, 'missing');
  assert.match(coverage.runs.opaque[0], /shell control flow/);
});

test('runner-default test names are not treated as application behavior', async t => {
  const w = await worker(t);
  for (const file of ['test-demo.mjs', 'task-test.mjs', 'task_test.mjs', 'tests.py'])
    await w.write(file, '// fixture\n');
  const manifest = await w.manifest(),
    r = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.deepEqual(r.behavior, []);
  assert.equal(r.status, 'not_needed');
});

test('Python relative imports cover only the package selected by the test', async t => {
  const w = await worker(t);
  await w.write(
    'chalko.config.json',
    JSON.stringify({ checks: [{ id: 'python', command: ['python', '-m', 'pytest', 'pkg_a/test_models.py'] }] }),
  );
  await w.write('pkg_a/models.py', 'def answer(): return 1\n');
  await w.write('pkg_b/models.py', 'def answer(): return 2\n');
  await w.write('pkg_a/test_models.py', 'from .models import answer\n');
  const manifest = await discover(w.root);
  const r = await regressionCoverage(w.root, { base: w.base, manifest });
  assert.deepEqual(r.covered, ['pkg_a/models.py']);
  assert.deepEqual(r.uncovered, ['pkg_b/models.py']);
});

test('an unchanged project reads no earlier version of its tests from Git', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-git-reads-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const testFile = i =>
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" +
    `test('case ${i}', () => {\n  assert.equal(${i} + 1, ${i + 1});\n});\n`;
  await mkdir(join(root, 'test'));
  for (let i = 0; i < 80; i++) await writeFile(join(root, 'test', 'case-' + i + '.test.mjs'), testFile(i));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'ok', command: [process.execPath, '-e', '0'] }] }),
  );
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    }).toString();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD').trim();
  const reads = [];
  const counting = async (cwd, args) => {
    if (args[0] === 'show' || args[0] === 'cat-file') reads.push(args.join(' '));
    return realGit(cwd, args);
  };
  const run = () =>
    evaluate(
      {
        root,
        baseline: { head, files: null, validators: [] },
        options: { trustChecks: true, requireTests: true, maxMinutes: 2 },
      },
      { git: counting },
    );
  assert.deepEqual((await run()).findings, []);
  assert.deepEqual(reads, []);
  await writeFile(join(root, 'test', 'case-3.test.mjs'), testFile(3).replace("'case 3'", "'case three'"));
  await run();
  // Only the test that changed is read, however many tests the project has.
  assert.ok(reads.length >= 1 && reads.length <= 3, reads.join('\n'));
  assert.ok(
    reads.every(read => read.includes('case-3.test.mjs')),
    reads.join('\n'),
  );
});
