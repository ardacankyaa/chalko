import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectRepository, checksForChangedPaths } from '../scripts/chalko/repository.mjs';
import { discover, readPolicy } from '../scripts/chalko/discovery.mjs';
import { initCommand } from '../scripts/chalko/init.mjs';
import { protectedValidationFiles, checkEntries, checkTargetFiles } from '../scripts/chalko/protection.mjs';
import { testRuns } from '../scripts/chalko/test-runs.mjs';
import { createTask, loadTask, runTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { hash, verificationGate } from '../scripts/chalko/evidence.mjs';
import { loadEvidenceKey, sealTaskEvidence, taskSealStatus } from '../scripts/chalko/evidence-seal.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';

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

test('auto-discovers safe bounded Python, Go, and Rust checks at root and in monorepo packages with metadata', async t => {
  const { root } = await fixture(t, {
    'pyproject.toml': '[tool.pytest.ini_options]\n',
    'tests/test_root.py': 'def test_ok(): assert True\n',
    'packages/ml/pyproject.toml': '[project]\nname = "ml"\n',
    'packages/ml/model_test.py': 'def test_model(): assert True\n',
    'packages/empty-py/pyproject.toml': '[project]\nname = "empty"\n',
    'packages/empty-py/app.py': 'x = 1\n',
    'go.mod': 'module example.org/root\n',
    'root_test.go': 'package root\n',
    'services/billing/go.mod': 'module example.org/billing\n',
    'services/billing/calc_test.go': 'package billing\n',
    'services/billing/testdata/ignored_test.go': 'package ignored\n',
    'services/no-tests/go.mod': 'module example.org/notests\n',
    'services/no-tests/main.go': 'package notests\n',
    'services/worker/Cargo.toml': '[package]\nname = "worker"\n',
    'services/worker/src/lib.rs': '#[test] fn works() {}\n',
    'services/empty-rs/Cargo.toml': '[package]\nname = "empty"\n',
  });

  const manifest = await inspectRepository(root);
  const byId = new Map(manifest.checks.map(c => [c.id, c]));

  assert.deepEqual(byId.get('pytest')?.command, ['python', '-m', 'pytest']);
  assert.equal(byId.get('pytest')?.cwd, root);
  assert.equal(byId.get('pytest')?.packageDir, '');
  assert.equal(byId.get('pytest')?.scope, '(root)');
  assert.equal(byId.get('pytest')?.ecosystem, 'python');
  assert.equal(byId.get('pytest')?.required, true);

  assert.deepEqual(byId.get('packages/ml:pytest')?.command, ['python', '-m', 'pytest']);
  assert.equal(byId.get('packages/ml:pytest')?.cwd, join(root, 'packages', 'ml'));
  assert.equal(byId.get('packages/ml:pytest')?.packageDir, 'packages/ml');
  assert.equal(byId.get('packages/ml:pytest')?.scope, 'packages/ml');

  assert.equal(byId.has('packages/empty-py:pytest'), false, 'Python package without test files must not emit pytest');

  assert.deepEqual(byId.get('go-test')?.command, ['go', 'test', './...']);
  assert.equal(byId.get('go-test')?.cwd, root);
  assert.equal(byId.get('go-test')?.packageDir, '');

  assert.deepEqual(byId.get('services/billing:go-test')?.command, ['go', 'test', './...']);
  assert.equal(byId.get('services/billing:go-test')?.cwd, join(root, 'services', 'billing'));
  assert.equal(byId.get('services/billing:go-test')?.packageDir, 'services/billing');

  assert.equal(byId.has('services/no-tests:go-test'), false, 'Go module without _test.go must not emit go-test');

  assert.deepEqual(byId.get('services/worker:cargo-test')?.command, ['cargo', 'test', '--offline']);
  assert.equal(byId.get('services/worker:cargo-test')?.cwd, join(root, 'services', 'worker'));
  assert.equal(byId.get('services/worker:cargo-test')?.packageDir, 'services/worker');
  assert.equal(byId.get('services/worker:cargo-test')?.scope, 'services/worker');

  assert.equal(
    byId.has('services/empty-rs:cargo-test'),
    false,
    'Cargo manifest without .rs files must not emit cargo-test',
  );

  // Gate trust boundary: untrusted runs stay blocked without executing commands; trusted runs pass mocked commands with exact cwd.
  const untrusted = await createTask(root, 'audit', { checksOnly: true, trustChecks: false });
  const invokedUntrusted = [];
  await runTask(untrusted, {
    executeCheck: async req => {
      invokedUntrusted.push(req);
      return {
        command: req.command,
        status: 'passed',
        exitCode: 0,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        output: 'ok',
      };
    },
  });
  assert.equal(invokedUntrusted.length, 0, 'untrusted checks must never execute');
  assert.ok(untrusted.evidence.every(e => e.status === 'blocked'));

  const trusted = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  const invokedTrusted = [];
  await runTask(trusted, {
    executeCheck: async req => {
      invokedTrusted.push({ command: req.command, cwd: req.cwd });
      return {
        command: req.command,
        status: 'passed',
        exitCode: 0,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        output: 'ok',
      };
    },
  });
  assert.ok(
    invokedTrusted.some(r => r.cwd === join(root, 'packages', 'ml') && r.command.join(' ') === 'python -m pytest'),
  );
  assert.ok(
    invokedTrusted.some(r => r.cwd === join(root, 'services', 'billing') && r.command.join(' ') === 'go test ./...'),
  );
  assert.ok(
    invokedTrusted.some(
      r => r.cwd === join(root, 'services', 'worker') && r.command.join(' ') === 'cargo test --offline',
    ),
  );
});

test('chalko.config.json supports safe relative cwd and rejects traversal, absolute, backslash, NUL, drive, nonexistent, and symlink paths', async t => {
  const { root, put } = await fixture(t, {
    'packages/api/pyproject.toml': '[project]\nname = "api"\n',
    'packages/api/test_api.py': 'def test_ok(): pass\n',
    'packages/api/file.txt': 'not a dir\n',
    'chalko.config.json': JSON.stringify({
      checks: [
        { id: 'api-py', cwd: 'packages/api', command: ['python', '-m', 'pytest', '-q'] },
        { id: 'packages/api:custom', cwd: 'packages/api', command: ['node', '-e', '0'] },
      ],
    }),
  });

  const policy = await readPolicy(root);
  assert.equal(policy.checks[0].cwd, 'packages/api', 'readPolicy keeps relative cwd portable for policyHash');

  const manifest = await discover(root);
  const apiPy = manifest.checks.find(c => c.id === 'api-py');
  assert.ok(apiPy);
  assert.equal(apiPy.cwd, join(root, 'packages', 'api'));
  assert.equal(apiPy.packageDir, 'packages/api');
  assert.equal(apiPy.scope, 'packages/api');
  assert.equal(apiPy.required, true);

  const customScoped = manifest.checks.find(c => c.id === 'packages/api:custom');
  assert.ok(customScoped);
  assert.equal(customScoped.cwd, join(root, 'packages', 'api'));

  // Reject unsafe cwd values fail-closed
  const badCwds = [
    '',
    '   ',
    null,
    123,
    '.',
    './packages/api',
    '../outside',
    'packages/../api',
    'packages/api/../api',
    '/packages/api',
    'packages/api/',
    'packages//api',
    'packages\\api',
    'C:/packages/api',
    'C:packages/api',
    'packages/api:stream',
    'packages/api\0',
    'packages/api\n',
    'packages/api.',
    'packages/api ',
    'packages/does-not-exist',
    'packages/api/file.txt',
  ];
  for (const bad of badCwds) {
    await put(
      'chalko.config.json',
      JSON.stringify({ checks: [{ id: 'bad', cwd: bad, command: ['node', '-e', '0'] }] }),
    );
    await assert.rejects(
      readPolicy(root),
      /cwd|working directory|Checks need/i,
      `expected rejection for cwd=${JSON.stringify(bad)}`,
    );
    await assert.rejects(
      discover(root),
      /cwd|working directory|Checks need/i,
      `expected discover rejection for cwd=${JSON.stringify(bad)}`,
    );
  }

  // Symlink / junction cwd must be rejected even when pointing inside or outside the repo
  const external = await mkdtemp(join(tmpdir(), 'chalko-monorepo-ext-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  let createdLink = false;
  try {
    await symlink(external, join(root, 'packages', 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir');
    createdLink = true;
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
  }
  if (createdLink) {
    await put(
      'chalko.config.json',
      JSON.stringify({ checks: [{ id: 'sym-ext', cwd: 'packages/ext-link', command: ['node', '-e', '0'] }] }),
    );
    await assert.rejects(readPolicy(root), /symbolic link|junction|outside/i);
    await assert.rejects(discover(root), /symbolic link|junction|outside/i);
  }
  let createdInternalLink = false;
  try {
    await symlink(
      join(root, 'packages', 'api'),
      join(root, 'packages', 'int-link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    createdInternalLink = true;
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
  }
  if (createdInternalLink) {
    await put(
      'chalko.config.json',
      JSON.stringify({ checks: [{ id: 'sym-int', cwd: 'packages/int-link', command: ['node', '-e', '0'] }] }),
    );
    await assert.rejects(readPolicy(root), /symbolic link|junction/i);
  }
});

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
  // Security invariant: deduplicated member's local validator script MUST remain protected!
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

  // 2. If chalko.config.json overrides root `test` with a non-workspace command, member `packages/api:test` must NOT be lost!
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

  // 3. Blocked root workspace script must NEVER drop runnable member checks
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

  // 4. Filtered turbo command must NOT deduplicate member checks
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

  // Root go test ./... must NOT falsely claim nested/nested_test.go ran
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

test('checksForChangedPaths reports affected vs unaffected checks honestly and init exposes packageDir/scope metadata', async t => {
  const { root } = await fixture(t, {
    'packages/api/package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'packages/api/src/server.mjs': 'export const ok = true;\n',
    'services/billing/go.mod': 'module example.org/billing\n',
    'services/billing/calc_test.go': 'package billing\n',
  });
  const manifest = await discover(root);
  const split = checksForChangedPaths(manifest.checks, ['packages/api/src/server.mjs']);
  assert.deepEqual(
    split.affected.map(c => c.id),
    ['packages/api:test'],
  );
  assert.deepEqual(
    split.unaffected.map(c => c.id),
    ['services/billing:go-test'],
  );

  // Root-level file change conservatively marks all checks affected
  const rootSplit = checksForChangedPaths(manifest.checks, ['chalko.config.json']);
  assert.equal(rootSplit.affected.length, 2);
  assert.equal(rootSplit.unaffected.length, 0);

  // init --json exposes packageDir/scope cleanly on matrix rows
  const logs = [];
  const origLog = console.log;
  console.log = msg => logs.push(msg);
  try {
    const code = await initCommand({ root, write: false, json: true });
    assert.equal(code, 0);
  } finally {
    console.log = origLog;
  }
  const report = JSON.parse(logs.join('\n'));
  const apiRow = report.matrix.find(r => r.checkId === 'packages/api:test');
  const goRow = report.matrix.find(r => r.checkId === 'services/billing:go-test');
  assert.equal(apiRow?.packageDir, 'packages/api');
  assert.equal(apiRow?.scope, 'packages/api');
  assert.equal(goRow?.packageDir, 'services/billing');
  assert.equal(goRow?.scope, 'services/billing');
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

  // 2. Cargo default-members + exclude respected in BOTH inspectRepository AND testRuns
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

  // 4. Fail-closed host program resolution: empty PATH refuses python/go/cargo without shell fallback
  for (const cmd of [
    ['python', '-m', 'pytest'],
    ['go', 'test', './...'],
    ['cargo', 'test', '--offline'],
  ]) {
    const res = await runCommand({ command: cmd, cwd: pyFix.root, env: { PATH: '' }, timeoutMs: 5000 });
    assert.equal(res.status, 'blocked', `expected fail-closed blocked status for ${cmd[0]} without host executable`);
    assert.match(res.output, /Host executable unavailable/i);
  }
});

test('a changed configured cwd reruns the check even when the source revision and command are unchanged', async t => {
  const command = ['node', '-e', '0'];
  const config = cwd => JSON.stringify({ checks: [{ id: 'same-check', cwd, command }] });
  const { root, put } = await fixture(t, {
    '.gitignore': 'chalko.config.json\n.chalko/\n',
    'first/input.txt': 'first',
    'second/input.txt': 'second',
    'chalko.config.json': config('first'),
  });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  const firstRevision = state.revision;
  const executed = [];
  const executeCheck = async req => {
    executed.push(req.cwd);
    return {
      command: req.command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    };
  };
  await runTask(state, { executeCheck });
  await runTask(await loadTask(root), { executeCheck });
  assert.deepEqual(executed, [join(root, 'first')], 'unchanged check should reuse its receipt');
  await put('chalko.config.json', config('second'));
  const reloaded = await loadTask(root);
  await runTask(reloaded, { executeCheck });
  assert.equal(reloaded.revision, firstRevision);
  assert.deepEqual(executed, [join(root, 'first'), join(root, 'second')]);
  assert.equal(reloaded.evidence.at(-1).cwdHash, hash(join(root, 'second')));
});

test('a legacy signed receipt without a cwd binding is stale and reruns on resume', async t => {
  const { root } = await fixture(t, {
    'app.mjs': 'export const value = 1;\n',
    'chalko.config.json': JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', '0'] }] }),
  });
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  let calls = 0;
  const executeCheck = async ({ command }) => {
    calls++;
    return {
      command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    };
  };
  await runTask(state, { executeCheck });
  assert.equal((await statusReport(state)).checks[0].current, true);
  const record = { ...state.evidence.at(-1) };
  delete record.cwdHash;
  const key = await loadEvidenceKey(root);
  const legacy = sealTaskEvidence(key, state, record);
  assert.equal(taskSealStatus(key, state, legacy), 'valid');
  state.evidence[state.evidence.length - 1] = legacy;
  await saveTask(state);

  const reloaded = await loadTask(root);
  const report = await statusReport(reloaded);
  assert.equal(report.checks[0].current, false);
  assert.ok(report.gate.reasons.includes('Check lacks execution evidence: test'));
  await runTask(reloaded, { executeCheck });
  assert.equal(calls, 2);
  assert.equal((await statusReport(reloaded)).checks[0].current, true);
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

test('a discovered workspace check remains independently addressable by a criterion', async t => {
  const checkId = 'packages/api:test';
  const { root } = await fixture(t, {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'], scripts: { test: 'turbo run test' } }),
    'packages/api/package.json': JSON.stringify({ name: '@project/api', scripts: { test: 'node --test' } }),
    'packages/api/test/handler.test.mjs': 'import test from "node:test"; test("handler", () => {});\n',
    'chalko.config.json': JSON.stringify({
      criteria: [{ id: 'api-handler', goal: 'Run the API handler tests', checkId }],
    }),
  });
  assert.ok((await inspectRepository(root)).deduplicatedChecks.some(check => check.id === checkId));
  assert.ok((await discover(root)).checks.some(check => check.id === checkId));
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

test('pytest addopts that change execution or selection cannot attest test coverage', async t => {
  const configs = [
    ['pytest.ini', '[pytest]\naddopts = --collect-only\n'],
    ['pyproject.toml', '[tool.pytest.ini_options]\naddopts = [\n  "--co",\n]\n'],
    ['tox.ini', '[pytest]\naddopts =\n    -k selected\n'],
    ['setup.cfg', '[tool:pytest]\naddopts = --ignore tests\n'],
  ];
  const results = [];
  for (const [name, config] of configs) {
    const { root } = await fixture(t, { [name]: config, 'tests/test_example.py': 'def test_example(): pass\n' });
    const coverage = await testRuns(root, {
      entries: [{ id: 'pytest', command: ['python', '-m', 'pytest'], cwd: '', files: [], scripts: [] }],
      tests: ['tests/test_example.py'],
    });
    results.push([name, [...coverage.run], coverage.opaque.length !== 0]);
  }
  assert.deepEqual(
    results,
    configs.map(([name]) => [name, [], true]),
  );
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

test('inferred workspace commands retain blocked member checks and do not dispatch their scripts', async t => {
  const checkId = 'packages/api:test';
  const { root, put } = await fixture(t, {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'], scripts: { test: 'turbo run test' } }),
    'packages/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'npm run publish' } }),
    'turbo.json': '{"tasks":{"test":{"outputs":[]}}}',
    'packages/api/turbo.jsonc': '{"extends":["//"]}',
    'chalko.config.json': JSON.stringify({ criteria: [{ id: 'api', goal: 'API tests pass', checkId }] }),
  });
  const manifest = await discover(root);
  assert.match(manifest.checks.find(check => check.id === checkId)?.blockedReason ?? '', /human review/i);
  assert.match(manifest.checks.find(check => check.id === 'test')?.blockedReason ?? '', /packages\/api:test/);
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  await runTask(state, {
    executeCheck: async () => assert.fail('a blocked workspace runner or member was dispatched'),
  });

  await put('chalko.config.json', JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', '0'] }] }));
  const override = (await discover(root)).checks;
  assert.equal(override.find(check => check.id === 'test').blockedReason, undefined);
  assert.match(override.find(check => check.id === checkId)?.blockedReason ?? '', /human review/i);
});

test('a criterion can retain pytest nested under a wrapped workspace member', async t => {
  const checkId = 'packages/ml:pytest';
  const { root } = await fixture(t, {
    'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'turbo run test' } }),
    'packages/ml/package.json': JSON.stringify({ name: 'ml', scripts: { test: 'python -m pytest' } }),
    'packages/ml/pytest.ini': '[pytest]\n',
    'packages/ml/tests/test_model.py': 'def test_model(): assert True\n',
    'chalko.config.json': JSON.stringify({ criteria: [{ id: 'ml', goal: 'Tests for the model run', checkId }] }),
  });
  const manifest = await discover(root);
  assert.ok(manifest.checks.some(check => check.id === checkId));
  assert.ok(manifest.deduplicatedChecks.some(record => record.id === 'packages/ml:test'));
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

test('pytest reads the configuration ancestry of explicit directory and file targets', async t => {
  const { root } = await fixture(t, {
    'pyproject.toml': '[project]\nname = "workspace"\n',
    'packages/ml/pytest.ini': '[pytest]\naddopts = --collect-only\n',
    'packages/ml/tests/test_model.py': 'def test_model(): assert True\n',
  });
  const tests = ['packages/ml/tests/test_model.py'];
  for (const target of ['packages/ml/tests', 'packages/ml/tests/test_model.py']) {
    const result = await testRuns(root, { entries: [{ id: 'target', command: ['pytest', target] }], tests });
    assert.equal(result.run.size, 0, target);
    assert.match(result.opaque[0], /packages\/ml\/pytest\.ini/);
  }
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

test('a failure from another cwd is historical evidence in the gate', async t => {
  const { root } = await fixture(t, {
    'app.mjs': 'export const value = 1;',
    'first/input.txt': 'input',
    'second/input.txt': 'input',
    'chalko.config.json': JSON.stringify({ checks: [{ id: 'check', cwd: 'second', command: ['node', '-e', '0'] }] }),
  });
  const manifest = await discover(root);
  const [check] = manifest.checks;
  const stale = {
    checkId: check.id,
    command: check.command,
    cwdHash: hash(join(root, 'first')),
    status: 'failed',
    exitCode: 1,
    revision: manifest.revision,
    endRevision: manifest.revision,
  };
  const state = { manifest, revision: manifest.revision, evidence: [stale], findings: [], reviewJobs: [] };
  const report = verificationGate(state, manifest.revision);
  assert.ok(!report.reasons.some(reason => reason.startsWith('Check failed:')));
  assert.ok(report.reasons.includes('Check stale: check'));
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
