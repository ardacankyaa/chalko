import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  runGate,
  decideGate,
  continuationReason,
  regressionCoverage,
  sessionHead,
  validatorPaths,
  gatePolicy,
} from '../scripts/chalko/gate.mjs';
import { checkEntries, checkTargetFiles } from '../scripts/chalko/protection.mjs';
import { testRuns, ISOLATED_REGRESSION_LIMITS } from '../scripts/chalko/test-runs.mjs';
import { verificationGate } from '../scripts/chalko/evidence.mjs';
import { discover } from '../scripts/chalko/harness.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
// Synthetic fixtures modelled on a delivery-worker project (npm test runs node checks/public.mjs, package.json protected).
// No provider or model calls: runTask and statusReport are fakes, Git is real.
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
const verified = (revision = 'r1') => ({
  gate: { status: 'Verified', revision, reasons: [], scope: 'synthetic' },
  checks: [],
  findings: [],
  visualReview: { configured: false, status: 'not_configured', findings: [], opportunities: [], views: [] },
  reviewedScopes: 1,
  totalScopes: 1,
  coverageLimits: [],
  pendingMutation: false,
  stopReason: null,
});
const stop = (root, active = false) => ({
  session_id: 's1',
  transcript_path: '/tmp/t.jsonl',
  cwd: root,
  hook_event_name: 'Stop',
  stop_hook_active: active,
});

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
  assert.equal(c.status, 'not_needed', 'before the fix checks/public.mjs was a changed behavior file needing a test');
  assert.deepEqual(c.behavior, []);
});

test('a session edit to a protected validator is sent as its own item and listed as protected', async t => {
  const w = await worker(t);
  await w.write('checks/public.mjs', PUBLIC + 'import "../test/batch.test.mjs";\n');
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs";\n');
  const reports = [verified('r1'), verified('r2'), verified('r3'), verified('r3')];
  const deps = {
    env: {},
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    async runTask(s) {
      s.manifest = await w.manifest();
      s.status = 'verified';
      return s;
    },
    statusReport: async () => reports.shift(),
  };
  const first = await runGate({ harness: 'claude', input: stop(w.root), root: w.root, deps });
  assert.equal(
    first.decision,
    'continue',
    'before the fix a verified report with an edited check target was allowed as Verified',
  );
  assert.match(
    first.reason,
    /1\. \[high\] You changed the protected validation file checks\/public\.mjs; restore it, and fix the product instead\./,
  );
  assert.match(
    first.reason,
    /do not edit validation\/oracle\/protected files \([^)]*checks\/public\.mjs/,
    'the resolved check target is in the protected list',
  );
  assert.doesNotMatch(
    first.reason,
    /You changed the protected validation file test\/batch\.test\.mjs/,
    'adding a test is what the criterion asks for',
  );
  const task = JSON.parse(await (await import('node:fs/promises')).readFile(join(w.root, '.chalko/task.json'), 'utf8'));
  assert.deepEqual(task.gateValidators.edited, ['checks/public.mjs']);
  assert.equal(task.gate.status, 'Needs review');
  assert.ok(
    verificationGate({ ...task, status: 'verified' }, task.gateValidators.revision).reasons.some(r =>
      /Protected validation file\(s\) changed in this session: checks\/public\.mjs/.test(r),
    ),
    'CLI status is not Verified either',
  );
  // The agent restores the validator: nothing protected is edited any more.
  await w.write('checks/public.mjs', PUBLIC);
  const second = await runGate({ harness: 'claude', input: stop(w.root, true), root: w.root, deps });
  assert.equal(second.kind, 'verified');
  // validatorPaths lists resolved targets even when the raw argv names only npm words.
  assert.deepEqual(
    validatorPaths(
      ['checks/public.mjs', 'src/batch.mjs'],
      { checks: [{ command: ['npm', 'run', 'test'] }] },
      [{ type: 'protected', path: 'checks/public.mjs' }],
      ['checks/public.mjs'],
    ),
    ['checks/public.mjs'],
  );
  assert.equal(
    decideGate({
      report: verified(),
      state: { status: 'verified' },
      gate: { rounds: 3, sentImprovements: [] },
      policy: { maxRounds: 3, requireTests: false },
      tampered: [{ type: 'protected', severity: 'high', id: 'protected:checks/public.mjs', path: 'checks/public.mjs' }],
    }).kind,
    'rounds_exhausted',
    'bounded: allowed, not Verified, once the rounds are used',
  );
});

test('a test no required check runs leaves the criterion unmet, and the item names checks/added/, which CHALKO always runs', async t => {
  const w = await worker(t);
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import {flush} from "../src/batch.mjs";\n');
  const manifest = await w.manifest(),
    c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'missing', 'only node checks/public.mjs runs, and it does not run test/batch.test.mjs');
  assert.deepEqual(c.notRun, ['src/batch.mjs']);
  assert.deepEqual(c.unrunTests, ['test/batch.test.mjs']);
  assert.ok(
    c.runs.locations.includes(
      'checks/added/<name>.test.mjs (CHALKO runs each file there as its own required check. ' +
        ISOLATED_REGRESSION_LIMITS +
        ')',
    ),
    c.runs.locations.join('; '),
  );
  const policy = { maxRounds: 3, requireTests: true },
    first = decideGate({
      report: verified(),
      state: { status: 'verified' },
      gate: { rounds: 0, sentImprovements: [], lastRevision: null },
      policy,
      coverage: c,
    });
  assert.equal(first.decision, 'continue');
  assert.notEqual(first.items[0].actionable, false, 'a test in checks/added/ needs no protected edit');
  const text = continuationReason({ kind: first.kind, items: first.items, round: 1, max: 3 });
  assert.match(text, /checks\/added\/<name>\.test\.mjs/);
  assert.ok(text.includes(ISOLATED_REGRESSION_LIMITS), 'the continuation states the sandbox limits in full');
  assert.doesNotMatch(text, /wiring one means editing a protected file/);
  // The agent moves its test to checks/added/: CHALKO runs it as its own required check, so the criterion is met.
  await w.write('checks/added/batch.test.mjs', 'import {flush} from "../../src/batch.mjs";\n');
  const after = await regressionCoverage(w.root, {
    base: w.base,
    checks: (await w.manifest()).checks,
    manifest: await w.manifest(),
  });
  assert.equal(after.status, 'covered');
  assert.deepEqual(after.covered, ['src/batch.mjs']);
  // --allow-untested still opts out.
  assert.equal(
    decideGate({
      report: verified(),
      state: { status: 'verified' },
      gate: { rounds: 0, sentImprovements: [] },
      policy: { ...policy, requireTests: false },
      coverage: c,
    }).kind,
    'verified',
  );
});
test('a test the session added that no required check runs is not listed as protected in the continuation', async t => {
  const w = await worker(t);
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('regression.test.mjs', 'import {flush} from "./src/batch.mjs";\n');
  const deps = {
    env: {},
    async runTask(s) {
      s.manifest = await w.manifest();
      s.status = 'verified';
      return s;
    },
    statusReport: async () => verified('r1'),
  };
  const a = await runGate({ harness: 'claude', input: stop(w.root), root: w.root, deps });
  assert.equal(a.decision, 'continue');
  assert.match(a.reason, /checks\/added\/<name>\.test\.mjs/);
  const rules = a.reason.split('\n').find(l => /^Rules:/.test(l)) ?? '';
  assert.doesNotMatch(rules, /regression\.test\.mjs/, 'the unrun test the item asks to move is not a protected file');
  assert.match(rules, /package\.json/, 'real validators stay listed');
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
test('custom directory discovery earns no credit while an independently registered regression counts', async t => {
  const reader =
    'import {readdir} from "node:fs/promises";const dir=new URL("./added/",import.meta.url);for(const f of await readdir(dir))await import(new URL(f,dir));\n' +
    PUBLIC;
  const w = await worker(t, { check: reader });
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs";\n');
  let manifest = await w.manifest(),
    c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'missing');
  assert.match(c.runs.locations[0], /^checks\/added\/<name>\.test\.mjs/);
  const v = decideGate({
    report: verified(),
    state: { status: 'verified' },
    gate: { rounds: 0, sentImprovements: [] },
    policy: { maxRounds: 3, requireTests: true },
    coverage: c,
  });
  assert.equal(v.items[0].actionable, true);
  assert.match(
    continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 }),
    /Required checks run tests from: checks\/added\/<name>\.test\.mjs.*Put each test there/,
  );
  await rm(join(w.root, 'test'), { recursive: true });
  await w.write('checks/added/batch.test.mjs', 'import "../../src/batch.mjs";\n');
  manifest = await w.manifest();
  c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'covered');
  assert.deepEqual(c.covered, ['src/batch.mjs']);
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
  // Only this CHALKO checkout's own scripts are exempt; the built-in checks name them by absolute path with forward slashes.
  const own = p => fileURLToPath(new URL(p, import.meta.url)).replaceAll('\\', '/'),
    ownUi = own('../scripts/chalko/ui-check.mjs'),
    ownCli = own('../scripts/chalko.mjs');
  const runsOf = async (id, command) =>
    testRuns(w.root, { entries: [{ id, command, cwd: '', files: [], scripts: [] }], tests });
  const chalkoUi = await runsOf('chalko:ui', ['node', ownUi, '--root', '.']);
  assert.deepEqual(
    [chalkoUi.run.size, chalkoUi.opaque.length],
    [0, 0],
    "CHALKO's own rendered check runs no project tests",
  );
  const chalkoSec = await runsOf('chalko:security', ['node', ownCli, 'scan', '.', '--fail-on', 'high']);
  assert.deepEqual(
    [chalkoSec.run.size, chalkoSec.opaque.length],
    [0, 0],
    "CHALKO's own security scan runs no project tests",
  );
  const otherChalko = await runsOf('custom', ['node', ownCli, 'audit', '.']);
  assert.equal(otherChalko.opaque.length, 1, 'non-built-in or non-scan invocations stay opaque');
  const otherId = await runsOf('custom', ['node', ownCli, 'scan', '.']);
  assert.equal(otherId.opaque.length, 1, 'only the chalko:security check id is exempt');
  // A script with the same name elsewhere, or inside the project, can run anything: it stays opaque.
  await mkdir(join(w.root, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(w.root, 'scripts', 'chalko.mjs'), '');
  await writeFile(join(w.root, 'scripts', 'chalko', 'ui-check.mjs'), '');
  for (const [id, command] of [
    ['chalko:security', ['node', 'scripts/chalko.mjs', 'scan', '.']],
    ['chalko:security', ['node', 'C:/v/scripts/chalko.mjs', 'scan', '.']],
    ['chalko:ui', ['node', 'scripts/chalko/ui-check.mjs', '--root', '.']],
    ['chalko:ui', ['node', 'C:/v/scripts/chalko/ui-check.mjs', '--root', '.']],
  ]) {
    const r = await runsOf(id, command);
    assert.deepEqual(
      [r.run.size, r.opaque.length],
      [0, 1],
      'a look-alike ' + command[1] + " is not treated as CHALKO's own check",
    );
  }
  // Windows paths compare without regard to slash style or letter case; elsewhere they compare exactly.
  const variant = ownCli.replaceAll('/', '\\').toUpperCase(),
    dotted = ownCli.replace(/\/scripts\/chalko\.mjs$/, '/scripts/./chalko.mjs');
  assert.deepEqual(
    (await runsOf('chalko:security', ['node', dotted, 'scan', '.'])).opaque.length,
    0,
    'a . segment of the own path is the same file',
  );
  assert.deepEqual(
    (await runsOf('chalko:security', ['node', variant, 'scan', '.'])).opaque.length,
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
  assert.deepEqual(c.covered, ['src/math.ts'], "the pilot app's config: npm test runs src/math.test.ts");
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
  for (const text of [
    'export default (condition ? {test:{include:["src/a.test.ts"]}} : {test:{}});',
    'export default {test:{include:["src/a.test.ts"],include:[]}};',
    'export default {test:{include:["src/**/*.test.ts"],exclude:["src/fixtures"]}};',
    'const globs=["src/**"];export default {test:{include:globs}};',
    'export default {test:{include:["src/**/*.test.ts"],coverage:{include:["src/**"]}}};',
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
test('a required check with unknown selection cannot verify a referencing test', async t => {
  const w = await worker(t, { scripts: { test: 'make test' } });
  await w.write('src/batch.mjs', 'export async function flush(){return [1];}\n');
  await w.write('test/batch.test.mjs', 'import "../src/batch.mjs";\n');
  const manifest = await w.manifest(),
    c = await regressionCoverage(w.root, { base: w.base, checks: manifest.checks, manifest });
  assert.equal(c.status, 'missing');
  assert.deepEqual(c.notRun, ['src/batch.mjs']);
  assert.match(c.runs.opaque[0], /make test/);
  assert.equal(gatePolicy('claude', {}).requireTests, true);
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
