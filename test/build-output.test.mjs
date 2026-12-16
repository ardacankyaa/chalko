import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../scripts/chalko/process.mjs';
import { SITE_FILES, publishedHtml } from '../scripts/build.mjs';

const script = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-build-output-')),
    root = join(base, 'project');
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  for (const [source] of SITE_FILES) {
    await mkdir(join(root, source, '..'), { recursive: true });
    await writeFile(
      join(root, source),
      source === 'site/index.html'
        ? '<title>Chalko</title><img src="../brand/mark.svg"><a href="../PRIVACY.md">Privacy</a>'
        : 'fixture',
    );
  }
  await writeFile(join(root, 'site/draft.txt'), 'draft');
  return {
    root,
    base,
    build: () => runCommand({ command: ['node', script], cwd: root, timeoutMs: 45000 }),
  };
}

test('the site build publishes only listed files and links repository files on GitHub', async t => {
  const { root, build } = await fixture(t);
  const result = await build();
  assert.equal(result.exitCode, 0, result.output);
  for (const [, name] of SITE_FILES) await access(join(root, 'dist', name));
  await access(join(root, 'dist/.nojekyll'));
  await assert.rejects(access(join(root, 'dist/draft.txt')), { code: 'ENOENT' });
  const html = await readFile(join(root, 'dist/index.html'), 'utf8');
  assert.ok(html.includes('src="brand/mark.svg"'));
  assert.ok(html.includes('href="https://github.com/ardacankyaa/chalko/blob/main/PRIVACY.md"'));
});

test('published HTML rewrites only parent-folder links', () => {
  assert.equal(
    publishedHtml('<a href="#install">x</a><a href="../LICENSE">y</a><img src="../brand/wordmark.svg">'),
    '<a href="#install">x</a><a href="https://github.com/ardacankyaa/chalko/blob/main/LICENSE">y</a><img src="brand/wordmark.svg">',
  );
});

test('a rebuild removes stale output instead of publishing it', async t => {
  const { root, build } = await fixture(t);
  assert.equal((await build()).exitCode, 0);
  await writeFile(join(root, 'dist/unexpected.json'), 'old output');
  await mkdir(join(root, 'dist/docs'));
  await writeFile(join(root, 'dist/docs/obsolete.md'), 'old output');
  const rebuilt = await build();
  assert.equal(rebuilt.exitCode, 0, rebuilt.output);
  for (const path of ['unexpected.json', 'docs/obsolete.md'])
    await assert.rejects(access(join(root, 'dist', path)), { code: 'ENOENT' });
});

test('the build fails without writing when a listed source is missing', async t => {
  const { root, build } = await fixture(t);
  await unlink(join(root, 'site/site.css'));
  const result = await build();
  assert.notEqual(result.exitCode, 0);
  await assert.rejects(access(join(root, 'dist')), { code: 'ENOENT' });
});

test('build refuses an output link instead of cleaning or writing outside its project', async t => {
  const { root, base, build } = await fixture(t),
    outside = join(base, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep.txt'), 'keep');
  try {
    await symlink(outside, join(root, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) {
      t.skip('Symlink unavailable');
      return;
    }
    throw e;
  }
  const result = await build();
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /Refusing linked or non-directory build output/);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(access(join(outside, 'index.html')), { code: 'ENOENT' });
});

test('build preserves an unexpected ordinary file at the output directory path', async t => {
  const { root, build } = await fixture(t);
  await writeFile(join(root, 'dist'), 'user marker');
  const result = await build();
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /Refusing linked or non-directory build output/);
  assert.equal(await readFile(join(root, 'dist'), 'utf8'), 'user marker');
});
