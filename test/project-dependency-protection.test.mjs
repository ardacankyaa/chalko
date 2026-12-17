import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../src/project/repository.mjs';
import { protectedValidationFiles } from '../src/project/protection.mjs';
import { validatorPaths } from '../src/project/validators.mjs';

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
    'a large lockfile still has a hash that protection can compare',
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
