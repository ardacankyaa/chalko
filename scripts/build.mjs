import { mkdir, copyFile, writeFile, readFile, lstat, realpath, rm } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { PANEL_FILES, PANEL_MODULES, PUBLIC_PANEL_DOCS } from './distribution-files.mjs';
import { syncReviewSkill } from './generate-review-skill.mjs';
const project = await realpath(process.cwd()),
  target = resolve(project, 'dist');
if (relative(project, target) !== 'dist') throw Error('Refusing build cleanup outside the project output directory');
// skills/harness-review/SKILL.md is the one hand-edited source; the build fails if src/exports.mjs lacks exactly one generated block.
await syncReviewSkill(project);
const files = [
  ...PANEL_FILES.map(name => ['web/' + name, name]),
  ...PANEL_MODULES.map(name => ['src/' + name, 'src/' + name]),
  ...PUBLIC_PANEL_DOCS.map(name => ['docs/' + name, 'docs/' + name]),
  ['skills/harness-review/SKILL.md', 'skills/harness-review/SKILL.md'],
  ['LICENSE', 'LICENSE'],
  ['NOTICE', 'NOTICE'],
];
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
  await copyFile(rootPath, destination);
}
await writeFile(resolve(target, '.nojekyll'), '');
const html = await readFile(resolve(target, 'index.html'), 'utf8');
if (!/<title>CHALKO\b/i.test(html)) throw Error('Missing application title');
console.log('Built dist/ with the panel, public documentation and notices.');
