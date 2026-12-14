import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink, access, symlink } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderSkillBlock } from '../scripts/generate-review-skill.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
import { PANEL_FILES, PANEL_MODULES, PUBLIC_PANEL_DOCS } from '../scripts/distribution-files.mjs';
const script = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));
// The build regenerates the embedded skill, so the fixture needs a valid generated block.
const content = path =>
  path === 'web/index.html'
    ? '<title>Chalko</title>'
    : path === 'src/exports.mjs'
      ? renderSkillBlock('fixture file') + '\n'
      : 'fixture file';
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-build-output-')),
    root = join(base, 'project');
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  const sources = [
    ...PANEL_FILES.map(name => 'web/' + name),
    ...PANEL_MODULES.map(name => 'src/' + name),
    ...PUBLIC_PANEL_DOCS.map(name => 'docs/' + name),
    'skills/harness-review/SKILL.md',
    'LICENSE',
    'NOTICE',
    'web/obsolete.txt',
    'docs/obsolete.md',
  ];
  for (const path of sources) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content(path));
  }
  return {
    root,
    base,
    build: (...args) => runCommand({ command: ['node', script, ...args], cwd: root, timeoutMs: 45000 }),
  };
}
test('Pages keeps the product at the project root and only publishes allowlisted assets', async t => {
  const { root, build } = await fixture(t);
  await mkdir(join(root, 'site'));
  await writeFile(
    join(root, 'site/index.html'),
    '<title>CHALKO product</title><img src="../docs/brand-mark.svg"><a href="../docs/guide.html">Guide</a><a href="../PRIVACY.md">Privacy</a>',
  );
  for (const name of [
    'site.js',
    'site.css',
    'gate.svg',
    'stop-hook.mp4',
    'intro.jpg',
    'terminal.jpg',
    'terminal.mp4',
    'draft.txt',
    'checkout.mp4',
    'receipt.jpg',
  ])
    await writeFile(join(root, 'site', name), 'fixture');
  const result = await build('--pages');
  assert.equal(result.exitCode, 0, result.output);
  const html = await readFile(join(root, 'dist/index.html'), 'utf8');
  assert.ok(html.includes('src="panel/docs/brand-mark.svg"'));
  assert.ok(html.includes('href="panel/docs/guide.html"'));
  assert.ok(html.includes('href="https://github.com/ardacankyaa/chalko/blob/main/PRIVACY.md"'));
  for (const name of [
    'site.js',
    'site.css',
    'gate.svg',
    'stop-hook.mp4',
    'intro.jpg',
    'terminal.jpg',
    'terminal.mp4',
    'panel/docs/guide.html',
    'panel/index.html',
    'panel/NOTICE',
  ])
    await access(join(root, 'dist', name));
  for (const name of ['draft.txt', 'checkout.mp4', 'receipt.jpg'])
    await assert.rejects(access(join(root, 'dist', name)), { code: 'ENOENT' });
});
test('a rebuild removes obsolete web and documentation output instead of publishing stale files', async t => {
  const { root, build } = await fixture(t);
  const initial = await build();
  assert.equal(initial.exitCode, 0, initial.output);
  for (const path of ['obsolete.txt', 'docs/obsolete.md'])
    await assert.rejects(() => access(join(root, 'dist', path)), { code: 'ENOENT' });
  await unlink(join(root, 'web/obsolete.txt'));
  await unlink(join(root, 'docs/obsolete.md'));
  for (const path of ['obsolete.txt', 'docs/obsolete.md', 'unexpected.json'])
    await writeFile(join(root, 'dist', path), 'old unintended output');
  const rebuilt = await build();
  assert.equal(rebuilt.exitCode, 0, rebuilt.output);
  for (const path of ['obsolete.txt', 'docs/obsolete.md', 'unexpected.json'])
    await assert.rejects(() => access(join(root, 'dist', path)), { code: 'ENOENT' });
  assert.match(await readFile(join(root, 'dist/index.html'), 'utf8'), /Chalko/);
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
  await assert.rejects(() => access(join(outside, 'index.html')), { code: 'ENOENT' });
});
test('build preserves an unexpected ordinary file at the output directory path', async t => {
  const { root, build } = await fixture(t);
  await writeFile(join(root, 'dist'), 'user marker');
  const result = await build();
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /Refusing linked or non-directory build output/);
  assert.equal(await readFile(join(root, 'dist'), 'utf8'), 'user marker');
});
test('build fails and publishes nothing when src/exports.mjs lost its generated skill block', async t => {
  const { root, build } = await fixture(t);
  await writeFile(join(root, 'src/exports.mjs'), 'export const SKILL = "stale";\n');
  const result = await build();
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /exactly one generated skill block/);
  await assert.rejects(() => access(join(root, 'dist/index.html')), { code: 'ENOENT' });
});
