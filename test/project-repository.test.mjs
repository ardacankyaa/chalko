import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectRepository, fingerprint } from '../src/project/repository.mjs';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-repository-'));
  const put = async (path, value) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), value);
  };
  try {
    await fn(root, put);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('repository inventory discovers real sources, validation scripts and unreviewed areas', () =>
  fixture(async (root, put) => {
    await put(
      'package.json',
      JSON.stringify({
        dependencies: { next: '15.0.0', react: '19.0.0' },
        scripts: {
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          test: 'node --test',
          build: 'next build',
          deploy: 'deploy production',
        },
      }),
    );
    await put('tsconfig.json', '{}');
    await put('src/app/page.tsx', 'export default function Page() {}');
    await put('src/credentials.ts', 'export function validateCredential() {}');
    const result = await inspectRepository(root);
    assert.ok(result.files.includes('src/app/page.tsx'));
    assert.ok(result.files.includes('src/credentials.ts'), 'credential-handling source code still requires review');
    assert.ok(result.stack.includes('Next.js'));
    assert.ok(result.stack.includes('TypeScript'));
    assert.deepEqual(
      result.checks.map(check => check.id),
      ['typecheck', 'lint', 'test', 'build'],
    );
    assert.ok(result.checks.every(check => check.required && check.command[0] === 'npm'));
    assert.ok(result.areas.length && result.areas.every(area => area.reviewRequired === true));
    assert.match(result.revision, /^[a-f0-9]{64}$/);
    assert.equal(await fingerprint(root), result.revision);
    assert.match(result.fileHashes['src/app/page.tsx'], /^[a-f0-9]{64}$/);
    assert.deepEqual(result.checks[0].command, ['npm', '--ignore-scripts', 'run', 'typecheck']);
    assert.match(result.digest, /src\/app\/page\.tsx/);
  }));

test('source edits invalidate evidence while generated files and secrets do not', () =>
  fixture(async (root, put) => {
    await put('src/main.js', 'export const value = 1;');
    const original = await fingerprint(root);
    await put('dist/main.js', 'generated');
    await put('.chalko/state.json', '{}');
    await put('node_modules/pkg/index.js', 'dependency');
    await put('.env.local', 'API_TOKEN=private');
    await put('secrets/prod.json', '{"token":"private"}');
    await put('secrets.json', '{"token":"private"}');
    await put('id_rsa', 'private');
    await put('private.pem', 'private');
    await put('logo.png', Buffer.from([137, 80, 78, 71, 0]));
    assert.equal(await fingerprint(root), original);
    const result = await inspectRepository(root);
    assert.deepEqual(result.files, ['src/main.js']);
    assert.ok(!result.digest.includes('API_TOKEN'));
    await put('src/main.js', 'export const value = 2;');
    assert.notEqual(await fingerprint(root), original);
  }));

test('Git ignores apply, but tracked ignored sources stay in the revision', () =>
  fixture(async (root, put) => {
    execFileSync('git', ['init', '-q', root]);
    await put('.gitignore', 'scratch/\ntracked.js\n');
    await put('scratch/cache.js', 'ignored');
    await put('tracked.js', 'keep');
    execFileSync('git', ['-C', root, 'add', '-f', 'tracked.js']);
    await put('src/main.js', 'source');
    const result = await inspectRepository(root);
    assert.ok(result.files.includes('tracked.js'));
    assert.ok(!result.files.some(path => path.startsWith('scratch/')));
    await put('tracked.js', 'changed');
    assert.notEqual(await fingerprint(root), result.revision);
  }));

test('nested packages have scoped checks and dangerous validation scripts are blocked', () =>
  fixture(async (root, put) => {
    await put(
      'apps/web/package.json',
      JSON.stringify({ scripts: { test: 'node --test', build: 'npm run deploy && next build' } }),
    );
    await put('service/pyproject.toml', '[project]\nname="service"\n');
    const result = await inspectRepository(root);
    assert.ok(result.stack.includes('Python'));
    const build = result.checks.find(check => check.id === 'apps/web:build');
    assert.ok(build.blockedReason);
    assert.equal(build.cwd, join(root, 'apps', 'web'));
    assert.ok(result.checks.find(check => check.id === 'apps/web:test'));
  }));

test('symlinked sources cannot escape the selected root', () =>
  fixture(async (root, put) => {
    await put('src/main.js', 'safe');
    const external = await mkdtemp(join(tmpdir(), 'chalko-outside-'));
    try {
      await writeFile(join(external, 'secret.js'), 'outside');
      try {
        await symlink(external, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      } catch (error) {
        if (['EPERM', 'EACCES'].includes(error.code)) return;
        throw error;
      }
      const result = await inspectRepository(root);
      assert.deepEqual(result.files, ['src/main.js']);
    } finally {
      await rm(external, { recursive: true, force: true });
    }
  }));

test('a data file too large to review still counts as a change', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-data-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const big = n => JSON.stringify(Array.from({ length: 30000 }, (_, i) => i * n));
  await writeFile(join(root, 'catalog.json'), big(1));
  await writeFile(join(root, 'index.mjs'), 'export const a = 1;\n');
  const before = installHashes(await discover(root));
  assert.ok(Object.hasOwn(before, 'catalog.json'));
  await writeFile(join(root, 'catalog.json'), big(2));
  const after = installHashes(await discover(root));
  assert.notEqual(after['catalog.json'], before['catalog.json']);
  // The same text with CRLF line endings is the same file, as it is for source.
  await writeFile(join(root, 'catalog.json'), big(2).replace(/,/g, ',\n'));
  const lf = installHashes(await discover(root))['catalog.json'];
  await writeFile(join(root, 'catalog.json'), big(2).replace(/,/g, ',\r\n'));
  assert.equal(installHashes(await discover(root))['catalog.json'], lf);
});
