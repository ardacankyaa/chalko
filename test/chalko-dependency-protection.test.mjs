import './support/owner-data.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
import { runGate, sessionHead, validatorPaths } from '../scripts/chalko/gate.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { isDependencyFile } from '../scripts/chalko/dependency-files.mjs';

// An agent must not change what gets installed without a person seeing it. A lockfile over the 256 KiB data limit must stay in
// the inventory, so an edit to it alone (a swapped `resolved` URL, a dropped `integrity`) is still visible to protection, and
// other ecosystems' manifests are protected too.

/** A package-lock.json above the inventory's large-data threshold, as real projects have. */
function largeLock(marker = 'a') {
  const packages = { '': { name: 'w', dependencies: { left: '^1.0.0' } } };
  for (let i = 0; i < 1200; i++)
    packages['node_modules/pkg-' + i] = {
      version: '1.0.' + i,
      resolved: 'https://registry.npmjs.org/pkg-' + i + '/-/pkg-' + i + '-1.0.' + i + '.tgz',
      integrity: 'sha512-' + marker.repeat(86) + '==',
    };
  packages['node_modules/left'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/left/-/left-1.0.0.tgz',
    integrity: 'sha512-' + 'b'.repeat(86) + '==',
  };
  return JSON.stringify({ name: 'w', lockfileVersion: 3, requires: true, packages }, null, 2);
}

async function folder(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-deps-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

test('dependency manifests, lockfiles and package-manager configuration are recognized across ecosystems', () => {
  for (const path of [
    'package.json',
    'web/package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'bun.lock',
    'bun.lockb',
    '.yarnrc.yml',
    '.pnpmfile.cjs',
    'requirements.txt',
    'requirements-dev.txt',
    'api/requirements_test.txt',
    'requirements/base.txt',
    'backend/requirements/prod.txt',
    'constraints.txt',
    'Pipfile',
    'Pipfile.lock',
    'poetry.lock',
    'uv.lock',
    'pdm.lock',
    'pyproject.toml',
    'Cargo.toml',
    'Cargo.lock',
    'go.mod',
    'go.sum',
    'go.work',
    'Gemfile',
    'Gemfile.lock',
    'composer.json',
    'composer.lock',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'gradle.lockfile',
    'packages.lock.json',
    'Package.resolved',
  ])
    assert.ok(isDependencyFile(path), path);
  for (const path of [
    'src/package.mjs',
    'docs/requirements.md',
    'lock.txt',
    'app.py',
    'docs/requirements/login.txt',
    'notes/requirements-review.md',
    'yarn.lock.bak',
    'src/Gemfile.rb',
  ])
    assert.ok(!isDependencyFile(path), path);
});

test('a lockfile over the large-data limit stays out of review but keeps a protected content hash', async t => {
  const root = await folder(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node scripts/validate.mjs' },
      dependencies: { left: '^1.0.0' },
    }),
    'package-lock.json': largeLock(),
    'scripts/validate.mjs': 'process.exit(0);',
    'app.js': 'export default 1;',
  });
  const manifest = await inspectRepository(root);
  assert.ok(!manifest.files.includes('package-lock.json'), 'the lockfile is still not sent to reviewers as source');
  assert.match(
    manifest.dependencyHashes?.['package-lock.json'] ?? '',
    /^[a-f0-9]{64}$/,
    'before the fix a large lockfile had no hash that protection could compare',
  );
  assert.ok((await protectedValidationFiles(manifest)).includes('package-lock.json'));
});

test("other ecosystems' dependency files are protected validators", async t => {
  const files = {
    'requirements.txt': 'flask==3.0.0\n',
    Pipfile: '[packages]\n',
    'poetry.lock': '# lock\n',
    'yarn.lock': '# yarn lockfile v1\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'Gemfile.lock': 'GEM\n',
    'composer.lock': '{}',
    'go.sum': 'example v1\n',
    'uv.lock': 'version = 1\n',
  };
  const root = await folder(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node scripts/validate.mjs' } }),
    'scripts/validate.mjs': 'process.exit(0);',
    'app.py': 'print(1)',
    ...files,
  });
  const manifest = await inspectRepository(root),
    protectedFiles = await protectedValidationFiles(manifest);
  for (const path of Object.keys(files)) assert.ok(protectedFiles.includes(path), path);
  assert.ok(!protectedFiles.includes('app.py'));
  // The Stop gate keeps only validator-shaped paths: dependency files must survive that filter, pyproject.toml included.
  assert.deepEqual(
    validatorPaths([...Object.keys(files), 'pyproject.toml', 'app.py'], manifest).sort(),
    [...Object.keys(files), 'pyproject.toml'].sort(),
  );
});

async function gitWorker(t, extra = {}) {
  const root = await folder(t, {
    'package.json': JSON.stringify({
      name: 'w',
      private: true,
      type: 'module',
      scripts: { test: 'node checks/public.mjs' },
      dependencies: { left: '^1.0.0' },
    }),
    'package-lock.json': largeLock(),
    'checks/public.mjs': 'console.log("ok");\n',
    'src/batch.mjs': 'export async function flush(){return [];}\n',
    '.gitignore': '.chalko/\n',
    ...extra,
  });
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-C', root, ...a],
        e => (e ? no(e) : ok()),
      ),
    );
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'fixture');
  return { root, base: await sessionHead(root) };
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

for (const [name, path, content] of [
  ['a large package-lock.json', 'package-lock.json', largeLock('c')],
  ['requirements.txt', 'requirements.txt', 'flask==3.0.1\nevil-flask==0.0.1\n'],
]) {
  test('the Stop gate sends a session edit to ' + name + ' back and does not report Verified', async t => {
    const w = await gitWorker(t, { 'requirements.txt': 'flask==3.0.1\n' });
    await writeFile(join(w.root, path), content);
    const reports = [verified('r1'), verified('r1')];
    const deps = {
      env: {},
      regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
      async runTask(s) {
        s.manifest = await inspectRepository(w.root);
        s.status = 'verified';
        return s;
      },
      statusReport: async () => reports.shift(),
    };
    const first = await runGate({ harness: 'claude', input: stop(w.root), root: w.root, deps });
    assert.equal(
      first.decision,
      'continue',
      'before the fix the edit was invisible and the stop was allowed as Verified',
    );
    assert.match(first.reason, new RegExp('You changed the protected validation file ' + path.replace('.', '\\.')));
    const task = JSON.parse(await readFile(join(w.root, '.chalko/task.json'), 'utf8'));
    assert.ok(task.gateValidators.edited.includes(path));
    assert.equal(task.gate.status, 'Needs review');
  });
}

test('an untouched large lockfile does not block the Stop gate', async t => {
  const w = await gitWorker(t);
  await writeFile(join(w.root, 'src/batch.mjs'), 'export async function flush(){return [1];}\n');
  const deps = {
    env: {},
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    async runTask(s) {
      s.manifest = await inspectRepository(w.root);
      s.status = 'verified';
      return s;
    },
    statusReport: async () => verified('r1'),
  };
  const result = await runGate({ harness: 'claude', input: stop(w.root), root: w.root, deps });
  assert.equal(result.kind, 'verified', result.reason);
});

// Repair loop (chalko fix): a native repair that also rewrites the large lockfile must stop for a person, as a package.json edit does.
async function repairFixture(t) {
  const root = await folder(t, {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
    'package-lock.json': largeLock(),
    'app.mjs': 'export const answer=42;\n',
    'checks/public.mjs':
      "import assert from 'node:assert/strict';import {answer} from '../app.mjs';assert.equal(answer,43);\n",
    'TASK.md': 'Export 43. Original validation is immutable.\n',
  });
  return {
    root,
    state: await createTask(root, 'fix', {
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      repairStrategy: 'native',
      maxIterations: 1,
    }),
  };
}
function repairAgent(f, { lock = false } = {}) {
  return async o => {
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (o.readOnly === false) {
      await writeFile(join(f.root, 'app.mjs'), 'export const answer=43;\n');
      if (lock) await writeFile(join(f.root, 'package-lock.json'), largeLock('d'));
      return { status: 'completed', usage, text: 'Applied source change.' };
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
test('a repair that rewrites a large lockfile stops for human review', async t => {
  const f = await repairFixture(t);
  await runTask(f.state, { invokeAgent: repairAgent(f, { lock: true }) });
  assert.equal(f.state.status, 'blocked', 'before the fix the lockfile rewrite went unnoticed');
  assert.equal(f.state.pendingMutation, true);
  assert.match(f.state.stopReason, /tests\/quality criteria/);
});
test('a repair that leaves the large lockfile alone still verifies, also from a checkpoint saved before dependency hashes existed', async t => {
  const f = await repairFixture(t);
  await runTask(f.state, { invokeAgent: repairAgent(f) });
  assert.equal(f.state.status, 'verified', f.state.stopReason);
  const legacy = await repairFixture(t);
  delete legacy.state.manifest.dependencyHashes;
  await runTask(legacy.state, { invokeAgent: repairAgent(legacy) });
  assert.equal(legacy.state.status, 'verified', legacy.state.stopReason);
});

// Upgrade compatibility: an install pin written before dependency files were protected lists none of them. It must not turn every
// unchanged yarn.lock or large lockfile into "edited"; Git still decides whether the session changed one.
test('an install pin written before dependency protection neither flags unchanged dependency files nor hides a session edit', async t => {
  const { recordInstalledPolicy } = await import('../scripts/chalko/gate.mjs');
  const { readOwnerRecord, writeOwnerRecord } = await import('../scripts/chalko/owner-records.mjs');
  const w = await gitWorker(t, { 'yarn.lock': '# yarn lockfile v1\n' });
  await recordInstalledPolicy(w.root);
  const pin = await readOwnerRecord(w.root, 'install-policy');
  assert.equal(pin.dependencies, 1);
  assert.ok(Object.hasOwn(pin.validators, 'package-lock.json'), 'a new pin includes the large lockfile');
  const legacy = {
    schema: 1,
    policyPin: pin.policyPin,
    validators: Object.fromEntries(
      Object.entries(pin.validators).filter(([p]) => !['yarn.lock', 'package-lock.json'].includes(p)),
    ),
  };
  await writeOwnerRecord(w.root, 'install-policy', legacy);
  const deps = {
    env: {},
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    async runTask(s) {
      s.manifest = await inspectRepository(w.root);
      s.status = 'verified';
      return s;
    },
    statusReport: async () => verified('r1'),
  };
  const clean = await runGate({
    harness: 'claude',
    input: stop(w.root),
    root: w.root,
    options: { requireInstallPin: true },
    deps,
  });
  assert.equal(clean.kind, 'verified', clean.reason);
  await writeFile(join(w.root, 'yarn.lock'), '# yarn lockfile v1\nevil@1.0.0:\n');
  const edited = await runGate({
    harness: 'claude',
    input: { ...stop(w.root), session_id: 's2' },
    root: w.root,
    options: { requireInstallPin: true },
    deps,
  });
  assert.equal(edited.decision, 'continue');
  assert.match(edited.reason, /You changed the protected validation file yarn\.lock/);
});

test('a large lockfile has the same install-pin hash in an LF folder and a CRLF worktree', async t => {
  const { createHash } = await import('node:crypto');
  const text = largeLock(),
    crlf = text.replaceAll('\n', '\r\n');
  const lf = await inspectRepository(await folder(t, { 'package.json': '{}', 'package-lock.json': text }));
  const win = await inspectRepository(await folder(t, { 'package.json': '{}', 'package-lock.json': crlf }));
  assert.notEqual(
    lf.dependencyHashes['package-lock.json'],
    win.dependencyHashes['package-lock.json'],
    'raw hashes still bind the exact bytes',
  );
  assert.equal(
    win.dependencyReviewHashes['package-lock.json'],
    lf.dependencyReviewHashes['package-lock.json'],
    'before the fix every Stop in a CRLF worktree reported the pinned lockfile as edited',
  );
  // Same normalization as fileReviewHashes, so a lockfile crossing the 256 KiB boundary keeps its pin.
  assert.equal(
    lf.dependencyReviewHashes['package-lock.json'],
    createHash('sha256').update(text, 'latin1').digest('hex'),
  );
});
