import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../src/project/repository.mjs';
import { isDependencyFile } from '../src/project/dependency-files.mjs';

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
    'a CRLF worktree must not report the pinned lockfile as edited',
  );
  // Same normalization as fileReviewHashes, so a lockfile crossing the 256 KiB boundary keeps its pin.
  assert.equal(
    lf.dependencyReviewHashes['package-lock.json'],
    createHash('sha256').update(text, 'latin1').digest('hex'),
  );
});
