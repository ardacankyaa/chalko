import { mkdir, copyFile, writeFile, readFile, lstat, realpath, rm } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { PANEL_FILES, PANEL_MODULES, PUBLIC_PANEL_DOCS } from './distribution-files.mjs';
import { syncReviewSkill } from './generate-review-skill.mjs';
const project = await realpath(process.cwd()),
  target = resolve(project, 'dist');
if (relative(project, target) !== 'dist') throw Error('Refusing build cleanup outside the project output directory');
// skills/harness-review/SKILL.md is the one hand-edited source; the build fails if src/exports.mjs lacks exactly one generated block.
await syncReviewSkill(project);
const pages = process.argv.includes('--pages');
const panel = [
  ...PANEL_FILES.map(name => ['web/' + name, name]),
  ...PANEL_MODULES.map(name => ['src/' + name, 'src/' + name]),
  ...PUBLIC_PANEL_DOCS.map(name => ['docs/' + name, 'docs/' + name]),
  ['skills/harness-review/SKILL.md', 'skills/harness-review/SKILL.md'],
  ['LICENSE', 'LICENSE'],
  ['NOTICE', 'NOTICE'],
];
// Keep local builds at the root. Only the Pages build nests the diagnostic panel.
const files = pages
  ? [
      ...panel.map(([source, name]) => [source, 'panel/' + name]),
      ...[
        'index.html',
        'site.css',
        'site.js',
        'gate.svg',
        'checkout.mp4',
        'receipt.jpg',
        'stop-hook.mp4',
        'intro.jpg',
        'terminal.jpg',
        'terminal.mp4',
      ].map(name => ['site/' + name, name]),
    ]
  : panel;
for (const [source] of files) {
  const path = resolve(project, source),
    info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (await realpath(path)) !== path)
    throw Error('Refusing non-regular or linked panel source: ' + source);
}
try {
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) throw Error('Refusing linked or non-directory build output');
  const actual = relative(project, await realpath(target));
  if ((process.platform === 'win32' ? actual.toLowerCase() : actual) !== 'dist')
    throw Error('Refusing build cleanup outside the project output directory');
  await rm(target, { recursive: true, force: true });
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
for (const [source, name] of files) {
  const rootPath = resolve(project, source),
    destination = resolve(target, name);
  await mkdir(dirname(destination), { recursive: true });
  if (source === 'site/index.html') {
    const html = (await readFile(rootPath, 'utf8'))
      .replaceAll('"../docs/', '"panel/docs/')
      .replaceAll('href="../', 'href="https://github.com/ardacankyaa/chalko/blob/main/');
    await writeFile(destination, html);
  } else await copyFile(rootPath, destination);
}
await writeFile(resolve(target, '.nojekyll'), '');
const html = await readFile(resolve(target, 'index.html'), 'utf8');
if (!/<title>CHALKO\b/i.test(html)) throw Error('Missing application title');
console.log(
  pages ? 'Built product site and panel in dist/.' : 'Built dist/ with the panel, public documentation and notices.',
);
