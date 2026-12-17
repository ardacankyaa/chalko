import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../src/project/repository.mjs';
import { discover } from '../src/project/discovery.mjs';
import { protectedValidationFiles, checkEntries, checkTargetFiles } from '../src/project/protection.mjs';
import { testRuns } from '../src/project/test-runs.mjs';
import { runCommand } from '../src/platform/process.mjs';

async function fixture(t, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-monorepo-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel, content) => {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), content);
  };
  for (const [rel, content] of Object.entries(files)) await put(rel, content);
  return { root, put };
}

test('deduplicates redundant Node workspace, Cargo workspace, package-script wrappers, and exact (cwd, command) checks without losing coverage or protection', async t => {
  // 1. Node workspace root (unblocked turbo run test) deduplicates member :test while preserving member :lint, non-workspace packages, and member validator protection
  const ws = await fixture(t, {
    'package.json': JSON.stringify({
      name: 'mono',
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'turbo run test' },
    }),
    'packages/api/package.json': JSON.stringify({
      name: '@mono/api',
      scripts: { test: 'node scripts/validate-api.mjs', lint: 'eslint .' },
    }),
    'packages/api/scripts/validate-api.mjs': 'console.log("ok");\n',
    'packages/api/src/index.mjs': 'export const api = 1;\n',
    'standalone/package.json': JSON.stringify({
      name: 'standalone',
      scripts: { test: 'node --test' },
    }),
    'standalone/index.mjs': 'export const s = 1;\n',
  });
  const wsManifest = await discover(ws.root);
  const wsIds = wsManifest.checks.map(c => c.id);
  assert.ok(wsIds.includes('test'));
  assert.ok(
    !wsIds.includes('packages/api:test'),
    'workspace member :test should be deduplicated under root turbo run test',
  );
  assert.ok(wsIds.includes('packages/api:lint'), 'unmatched role :lint must remain required');
  assert.ok(wsIds.includes('standalone:test'), 'non-workspace package must not be deduplicated');
  const rootTest = wsManifest.checks.find(c => c.id === 'test');
  assert.ok(rootTest.dedupedFrom?.some(d => d.id === 'packages/api:test' && d.reason === 'covered_by_workspace_root'));
  assert.ok(wsManifest.deduplicatedChecks?.some(d => d.id === 'packages/api:test' && d.keptId === 'test'));
  // A deduplicated member's local validator script must remain protected
  const wsProtected = await protectedValidationFiles(wsManifest);
  const wsTargets = await checkTargetFiles(wsManifest);
  assert.ok(
    wsProtected.includes('packages/api/scripts/validate-api.mjs'),
    'deduplicated member check validator must stay protected',
  );
  assert.ok(
    wsTargets.includes('packages/api/scripts/validate-api.mjs'),
    'deduplicated member check validator must remain in checkTargets',
  );

  // 2. If chalko.config.json overrides root `test` with a non-workspace command, member `packages/api:test` must not be lost
  await ws.put(
    'chalko.config.json',
    JSON.stringify({
      checks: [{ id: 'test', command: ['node', '--test', 'root.test.mjs'] }],
    }),
  );
  const overridden = await discover(ws.root);
  assert.ok(
    overridden.checks.some(c => c.id === 'packages/api:test'),
    'overriding root test with non-workspace command must restore member check',
  );

  // 3. Blocked root workspace script must never drop runnable member checks
  const blockedWs = await fixture(t, {
    'package.json': JSON.stringify({
      name: 'blocked-mono',
      workspaces: ['packages/*'],
      scripts: { test: 'npm run test --workspaces' },
    }),
    'packages/api/package.json': JSON.stringify({
      name: '@mono/api',
      scripts: { test: 'node --test' },
    }),
  });
  const blockedManifest = await inspectRepository(blockedWs.root);
  assert.ok(blockedManifest.checks.find(c => c.id === 'test')?.blockedReason);
  assert.ok(
    blockedManifest.checks.some(c => c.id === 'packages/api:test'),
    'blocked root check must not drop runnable member check',
  );

  // 4. Filtered turbo command must not deduplicate member checks
  const filteredWs = await fixture(t, {
    'package.json': JSON.stringify({
      name: 'filtered-mono',
      workspaces: ['packages/*'],
      scripts: { test: 'turbo run test --filter=@mono/web' },
    }),
    'packages/api/package.json': JSON.stringify({
      name: '@mono/api',
      scripts: { test: 'node --test' },
    }),
  });
  const filteredManifest = await inspectRepository(filteredWs.root);
  assert.ok(
    filteredManifest.checks.some(c => c.id === 'packages/api:test'),
    'filtered workspace command must not drop member checks',
  );

  // 5. Cargo virtual workspace deduplicates covered members, preserves excluded crates
  const rustWs = await fixture(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["tools/standalone"]\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\n',
    'crates/core/src/lib.rs': '#[test] fn core_ok() {}\n',
    'crates/api/Cargo.toml': '[package]\nname = "api"\n',
    'crates/api/tests/integration.rs': '#[test] fn api_ok() {}\n',
    'tools/standalone/Cargo.toml': '[package]\nname = "standalone"\n',
    'tools/standalone/src/main.rs': 'fn main() {}\n',
  });
  const rustManifest = await inspectRepository(rustWs.root);
  assert.ok(rustManifest.checks.some(c => c.id === 'cargo-test' && c.cwd === rustWs.root));
  assert.ok(!rustManifest.checks.some(c => c.id === 'crates/core:cargo-test'));
  assert.ok(!rustManifest.checks.some(c => c.id === 'crates/api:cargo-test'));
  assert.ok(rustManifest.checks.some(c => c.id === 'tools/standalone:cargo-test'));
  const rootCargo = rustManifest.checks.find(c => c.id === 'cargo-test');
  assert.equal(rootCargo.dedupedFrom?.length, 2);
  assert.ok(rootCargo.dedupedFrom.every(d => d.reason === 'covered_by_cargo_workspace'));

  // 6. Exact normalized (cwd, command) deduplication: configured check wins over auto-discovered check
  const exactDup = await fixture(t, {
    'packages/ml/pyproject.toml': '[project]\nname = "ml"\n',
    'packages/ml/test_ml.py': 'def test_ok(): pass\n',
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'ml-suite', cwd: 'packages/ml', command: ['python', '-m', 'pytest'] }],
    }),
  });
  const dupManifest = await discover(exactDup.root);
  assert.equal(dupManifest.checks.filter(c => c.cwd === join(exactDup.root, 'packages', 'ml')).length, 1);
  const kept = dupManifest.checks.find(c => c.id === 'ml-suite');
  assert.ok(kept, 'configured check should win over auto-discovered duplicate');
  assert.ok(kept.dedupedFrom?.some(d => d.id === 'packages/ml:pytest' && d.reason === 'duplicate_command'));

  // 7. Package.json wrapper running the exact same non-Node command in the same cwd deduplicates cleanly
  const wrapped = await fixture(t, {
    'package.json': JSON.stringify({ scripts: { test: 'python -m pytest' } }),
    'pyproject.toml': '[project]\nname = "wrapped"\n',
    'test_app.py': 'def test_ok(): pass\n',
  });
  const wrappedManifest = await inspectRepository(wrapped.root);
  assert.deepEqual(
    wrappedManifest.checks.map(c => c.id),
    ['test'],
  );
  assert.ok(
    wrappedManifest.checks[0].dedupedFrom?.some(d => d.id === 'pytest' && d.reason === 'wrapped_by_package_script'),
  );
});

test('protects non-Node test files, benches, and configs while keeping application source editable', async t => {
  const { root } = await fixture(t, {
    'pyproject.toml': '[tool.pytest.ini_options]\n',
    'conftest.py': 'import pytest\n',
    'pkg/app.py': 'def calc(): return 1\n',
    'pkg/test_calc.py': 'def test_calc(): pass\n',
    'pkg/billing_test.py': 'def test_billing(): pass\n',
    'go.mod': 'module example.org/svc\n',
    'svc/handler.go': 'package svc\n',
    'svc/handler_test.go': 'package svc\n',
    'Cargo.toml': '[package]\nname = "demo"\n',
    '.cargo/config.toml': '[build]\n',
    'clippy.toml': 'cognitive-complexity-threshold = 20\n',
    'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
    'tests/integration.rs': '#[test] fn it_works() {}\n',
    'benches/perf.rs': 'fn bench() {}\n',
  });
  const manifest = await discover(root);
  const protectedFiles = await protectedValidationFiles(manifest);

  for (const mustProtect of [
    'pyproject.toml',
    'conftest.py',
    'pkg/test_calc.py',
    'pkg/billing_test.py',
    'go.mod',
    'svc/handler_test.go',
    'Cargo.toml',
    '.cargo/config.toml',
    'clippy.toml',
    'tests/integration.rs',
    'benches/perf.rs',
  ]) {
    assert.ok(protectedFiles.includes(mustProtect), `expected protected: ${mustProtect}`);
  }
  for (const mustStayEditable of ['pkg/app.py', 'svc/handler.go', 'src/lib.rs']) {
    assert.equal(
      protectedFiles.includes(mustStayEditable),
      false,
      `application source must remain editable: ${mustStayEditable}`,
    );
  }
});

test('testRuns respects non-Node monorepo cwds, Go module boundaries, Cargo filters, and pytest filters', async t => {
  const { root } = await fixture(t, {
    'go.mod': 'module example.org/root\n',
    'root_test.go': 'package root\n',
    'nested/go.mod': 'module example.org/nested\n',
    'nested/nested_test.go': 'package nested\n',
    'packages/ml/pyproject.toml': '[project]\nname = "ml"\n',
    'packages/ml/test_model.py': 'def test_m(): pass\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\n',
    'crates/core/tests/core.rs': '#[test] fn c() {}\n',
    'crates/other/Cargo.toml': '[package]\nname = "other"\n',
    'crates/other/tests/other.rs': '#[test] fn o() {}\n',
  });
  const manifest = await discover(root);
  const entries = await checkEntries(manifest);
  const tests = [
    'root_test.go',
    'nested/nested_test.go',
    'packages/ml/test_model.py',
    'crates/core/tests/core.rs',
    'crates/other/tests/other.rs',
  ];

  // Root go test ./... must not falsely claim nested/nested_test.go ran
  const rootGoOnly = await testRuns(root, { entries: [entries.find(e => e.id === 'go-test')], tests });
  assert.deepEqual([...rootGoOnly.run].sort(), ['root_test.go']);

  // Nested go-test runs nested/nested_test.go
  const nestedGoOnly = await testRuns(root, { entries: [entries.find(e => e.id === 'nested:go-test')], tests });
  assert.deepEqual([...nestedGoOnly.run].sort(), ['nested/nested_test.go']);

  // All discovered checks together cover all 5 tests cleanly
  const all = await testRuns(root, { entries, tests });
  assert.deepEqual([...all.run].sort(), [...tests].sort());

  // Filtered / compile-only non-Node invocations must stay opaque (never falsely attest coverage)
  for (const cmd of [
    ['python', '-m', 'pytest', '--collect-only'],
    ['python', '-m', 'pytest', '-k', 'smoke'],
    ['go', 'test', '-run', 'TestOnlyOne', './...'],
    ['go', 'test', '-c', './...'],
    ['cargo', 'test', '--no-run'],
    ['cargo', 'test', '--lib'],
    ['cargo', 'nextest', 'list'],
  ]) {
    const res = await testRuns(root, {
      entries: [{ id: 'filtered', command: cmd, cwd: '', files: [], scripts: [] }],
      tests,
    });
    assert.equal(res.run.size, 0, `filtered/non-executing command must not attest test coverage: ${cmd.join(' ')}`);
    assert.ok(res.opaque.length > 0, `expected opaque reason for: ${cmd.join(' ')}`);
  }
});

test('pnpm-workspace.yaml, configured workspace runners, Cargo default-members/exclude boundaries, pytest nodeids, and fail-closed host resolution', async t => {
  // 1. pnpm-workspace.yaml + configured pnpm -r test deduplicates workspace member while ignoring negated workspace entry
  const pnpmWs = await fixture(t, {
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "!packages/legacy"\n',
    'packages/core/package.json': JSON.stringify({ name: 'core', scripts: { test: 'node --test' } }),
    'packages/legacy/package.json': JSON.stringify({ name: 'legacy', scripts: { test: 'node --test' } }),
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'ws-test', command: ['pnpm', '-r', 'test'] }],
    }),
  });
  const pnpmManifest = await discover(pnpmWs.root);
  assert.ok(pnpmManifest.checks.some(c => c.id === 'ws-test'));
  assert.ok(
    !pnpmManifest.checks.some(c => c.id === 'packages/core:test'),
    'workspace member deduplicated under configured pnpm -r test',
  );
  assert.ok(
    pnpmManifest.checks.some(c => c.id === 'packages/legacy:test'),
    'negated workspace member must stay required',
  );

  // 2. Cargo default-members + exclude respected in both inspectRepository and testRuns
  const cargoWs = await fixture(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\ndefault-members = ["crates/core"]\nexclude = ["tools/extra"]\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\n',
    'crates/core/tests/core.rs': '#[test] fn ok() {}\n',
    'crates/opt/Cargo.toml': '[package]\nname = "opt"\n',
    'crates/opt/tests/opt.rs': '#[test] fn ok() {}\n',
    'tools/extra/Cargo.toml': '[package]\nname = "extra"\n',
    'tools/extra/tests/extra.rs': '#[test] fn ok() {}\n',
  });
  const cargoManifest = await discover(cargoWs.root);
  assert.ok(cargoManifest.checks.some(c => c.id === 'cargo-test'));
  assert.ok(
    !cargoManifest.checks.some(c => c.id === 'crates/core:cargo-test'),
    'default-member covered by root cargo-test',
  );
  assert.ok(
    cargoManifest.checks.some(c => c.id === 'crates/opt:cargo-test'),
    'non-default-member must keep its own cargo-test',
  );
  assert.ok(
    cargoManifest.checks.some(c => c.id === 'tools/extra:cargo-test'),
    'excluded crate must keep its own cargo-test',
  );

  const cargoEntries = await checkEntries(cargoManifest);
  const rootCargoRuns = await testRuns(cargoWs.root, {
    entries: [cargoEntries.find(e => e.id === 'cargo-test')],
    tests: ['crates/core/tests/core.rs', 'crates/opt/tests/opt.rs', 'tools/extra/tests/extra.rs'],
  });
  assert.deepEqual(
    [...rootCargoRuns.run],
    ['crates/core/tests/core.rs'],
    'root cargo test must only claim covered default-members',
  );

  // 3. py -3 -m pytest recognized by testRuns and pytest nodeid target protected by protection.mjs
  const pyFix = await fixture(t, {
    'tests/test_api.py': 'def test_ok(): pass\n',
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'api-nodeid', command: ['py', '-3', '-m', 'pytest', 'tests/test_api.py::test_ok'] }],
    }),
  });
  const pyManifest = await discover(pyFix.root);
  const pyTargets = await checkTargetFiles(pyManifest);
  assert.ok(pyTargets.includes('tests/test_api.py'), 'pytest nodeid path should be resolved as checkTarget');
  const pyRuns = await testRuns(pyFix.root, { entries: await checkEntries(pyManifest), tests: ['tests/test_api.py'] });
  assert.deepEqual([...pyRuns.run], ['tests/test_api.py']);

  // 4. With an empty PATH, python, go and cargo are refused instead of falling back to a shell
  for (const cmd of [
    ['python', '-m', 'pytest'],
    ['go', 'test', './...'],
    ['cargo', 'test', '--offline'],
  ]) {
    const res = await runCommand({ command: cmd, cwd: pyFix.root, env: { PATH: '' }, timeoutMs: 5000 });
    assert.equal(res.status, 'blocked', `expected fail-closed blocked status for ${cmd[0]} without host executable`);
    assert.match(res.reason, /Host executable unavailable/i);
  }
});

test('a workspace preview cannot replace a required package check', async t => {
  const { root, put } = await fixture(t, {
    'package.json': JSON.stringify({ private: true, packageManager: 'npm@11.0.0', workspaces: ['packages/*'] }),
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'nx.json': '{}',
  });
  for (const command of [
    ['turbo', 'run', 'test', '--dry=json'],
    ['npm', 'run', 'test', '--workspaces', '--dry-run'],
    ['pnpm', '-r', 'test', '--help'],
    ['yarn', 'workspaces', 'foreach', '-A', '--dry-run', 'run', 'test'],
    ['nx', 'run-many', '--target=test', '--help'],
  ]) {
    await put('chalko.config.json', JSON.stringify({ checks: [{ id: 'workspace-test', command }] }));
    const manifest = await discover(root);
    assert.ok(
      manifest.checks.some(check => check.id === 'packages/api:test'),
      command.join(' '),
    );
  }
});

test('a workspace runner can replace checks only for its own membership', async t => {
  const { root } = await fixture(t, {
    'package.json': JSON.stringify({ private: true, packageManager: 'npm@11.0.0', workspaces: ['npm/*'] }),
    'pnpm-workspace.yaml': 'packages:\n  - pnpm/*\n',
    'npm/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'pnpm/jobs/package.json': JSON.stringify({ name: 'jobs', scripts: { test: 'node --test' } }),
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'workspace-test', command: ['npm', 'run', 'test', '--workspaces'] }],
    }),
  });
  const manifest = await discover(root);
  assert.ok(manifest.checks.some(check => check.id === 'pnpm/jobs:test'));
  assert.ok(!manifest.checks.some(check => check.id === 'npm/api:test'));
});

test('identical explicitly configured commands retain both linkable check IDs', async t => {
  const command = ['node', '-e', '0'];
  const { root } = await fixture(t, {
    'ACCEPTANCE.md': 'Both requirements exist.\n',
    'chalko.config.json': JSON.stringify({
      checks: [
        { id: 'first', command },
        { id: 'second', command },
      ],
      criteria: [
        {
          id: 'second-criterion',
          goal: 'Second check verifies this criterion',
          criteriaPath: 'ACCEPTANCE.md',
          checkId: 'second',
        },
      ],
    }),
  });
  const manifest = await discover(root);
  assert.deepEqual(manifest.checks.map(check => check.id).sort(), ['first', 'second']);
});

test('Cargo defaults select only the root package of a nonvirtual workspace', async t => {
  const { root, put } = await fixture(t, {
    'Cargo.toml': '[package]\nname = "root"\nversion = "0.1.0"\n[workspace]\nmembers = ["crates/*"]\n',
    'tests/root.rs': '#[test] fn verifies_root() {}\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
    'crates/core/tests/core.rs': '#[test] fn verifies_core() {}\n',
  });
  const tests = ['tests/root.rs', 'crates/core/tests/core.rs'];
  const discovered = await discover(root);
  assert.deepEqual(discovered.checks.map(check => check.id).sort(), ['cargo-test', 'crates/core:cargo-test']);
  const rootCheck = (await checkEntries(discovered)).find(entry => entry.id === 'cargo-test');
  assert.deepEqual([...(await testRuns(root, { entries: [rootCheck], tests })).run], ['tests/root.rs']);

  await put(
    'Cargo.toml',
    '[package]\nname = "root"\n[workspace]\nmembers = ["crates/*"]\ndefault-members = ["crates/core"]\n',
  );
  assert.deepEqual([...(await testRuns(root, { entries: [rootCheck], tests })).run], ['crates/core/tests/core.rs']);
  const allMembers = { ...rootCheck, command: [...rootCheck.command, '--workspace'] };
  assert.deepEqual([...(await testRuns(root, { entries: [allMembers], tests })).run], tests);
});

test('pnpm recognizes a quoted member exclusion followed by an inline comment', async t => {
  const { root, put } = await fixture(t, {
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/manual' # run this validator independently\n",
    'packages/auto/package.json': JSON.stringify({ name: 'auto', scripts: { test: 'node --test' } }),
    'packages/manual/package.json': JSON.stringify({ name: 'manual', scripts: { test: 'node --test' } }),
    'chalko.config.json': JSON.stringify({ checks: [{ id: 'all-tests', command: ['pnpm', '-r', 'test'] }] }),
  });
  const checks = (await discover(root)).checks;
  assert.ok(checks.some(check => check.id === 'packages/manual:test'));
  assert.ok(!checks.some(check => check.id === 'packages/auto:test'));
  await put('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n  - ['!packages/manual']\n");
  assert.ok((await discover(root)).checks.some(check => check.id === 'packages/manual:test'));
});

test('npm workspace coverage does not credit the root package script by default', async t => {
  const { root } = await fixture(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'node --test test/root.test.mjs' },
    }),
    'test/root.test.mjs': 'import test from "node:test"; test("root", () => {});\n',
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'chalko.config.json': JSON.stringify({ checks: [{ id: 'test', command: ['npm', '--workspaces', 'run', 'test'] }] }),
  });
  const entries = await checkEntries(await discover(root));
  const result = await testRuns(root, { entries, tests: ['test/root.test.mjs'] });
  assert.equal(result.run.size, 0);
  assert.ok(result.opaque.length, 'the selection of member tests is unknown');
});

test('Turbo task configuration is a protected validator', async t => {
  const { root } = await fixture(t, {
    'turbo.json': '{"tasks":{"test":{"outputs":[]}}}',
    'packages/api/turbo.jsonc': '{"extends":["//"]}',
  });
  const manifest = await discover(root);
  const protectedFiles = await protectedValidationFiles(manifest);
  assert.ok(protectedFiles.includes('turbo.json'));
  assert.ok(protectedFiles.includes('packages/api/turbo.jsonc'));
});

test('an ambiguous inferred workspace invocation stays blocked before dispatch', async t => {
  const { root, put } = await fixture(t, {
    'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'turbo run test --concurrency=2' } }),
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'npm run publish' } }),
  });
  const blockers = [];
  for (const scripts of [
    { test: 'turbo run test --concurrency=2' },
    { test: 'npm run all-tests', 'all-tests': 'turbo run test' },
    { test: 'node --version && turbo run test' },
  ]) {
    await put('package.json', JSON.stringify({ workspaces: ['packages/*'], scripts }));
    const check = (await discover(root)).checks.find(check => check.id === 'test');
    blockers.push({ script: scripts.test, blocked: !!check?.blockedReason });
  }
  assert.ok(
    blockers.every(check => check.blocked),
    JSON.stringify(blockers),
  );
});

test('quoted Cargo workspace keys and dotted pytest options keep exact selection', async t => {
  const { root, put } = await fixture(t, {
    'Cargo.toml': '["workspace"]\n"members" = ["crates/*"]\n"default-members" = ["crates/core"]\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\n',
    'crates/core/tests/core.rs': '#[test] fn core() {}\n',
    'crates/other/Cargo.toml': '[package]\nname = "other"\n',
    'crates/other/tests/other.rs': '#[test] fn other() {}\n',
    'pyproject.toml': 'tool.pytest.ini_options.addopts = "--collect-only"\n',
    'tests/test_example.py': 'def test_example(): assert True\n',
  });
  const cases = [];
  for (const cargoConfig of [
    '["workspace"]\n"members" = ["crates/*"]\n"default-members" = ["crates/core"]\n',
    '[workspace]\nmembers = ["crates/*"]\n"default-members" = ["crates/core"]\n',
  ]) {
    await put('Cargo.toml', cargoConfig);
    const manifest = await discover(root);
    cases.push(
      manifest.checks
        .filter(check => check.ecosystem === 'rust')
        .map(check => check.id)
        .sort(),
    );
  }
  const pytest = await testRuns(root, {
    entries: [{ id: 'pytest', command: ['python', '-m', 'pytest'] }],
    tests: ['tests/test_example.py'],
  });
  assert.deepEqual(
    { cargo: cases, pytest: [...pytest.run] },
    {
      cargo: [
        ['cargo-test', 'crates/other:cargo-test'],
        ['cargo-test', 'crates/other:cargo-test'],
      ],
      pytest: [],
    },
  );
});
