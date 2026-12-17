// Builds the product site into dist/ for GitHub Pages.
import { copyFile, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'https://github.com/ardacankyaa/chalko/blob/main/';

// Exact paths keep scratch files and drafts in site/ out of the published build.
export const SITE_FILES = Object.freeze([
  ['site/index.html', 'index.html'],
  ['site/site.css', 'site.css'],
  ['site/site.js', 'site.js'],
  ['site/brand.css', 'brand.css'],
  ['site/gate.svg', 'gate.svg'],
  ['site/stop-hook.mp4', 'stop-hook.mp4'],
  ['site/intro.jpg', 'intro.jpg'],
  ['site/terminal.jpg', 'terminal.jpg'],
  ['site/terminal.mp4', 'terminal.mp4'],
  ['site/fonts/geist-latin-wght-normal.woff2', 'fonts/geist-latin-wght-normal.woff2'],
  ['site/fonts/geist-latin-ext-wght-normal.woff2', 'fonts/geist-latin-ext-wght-normal.woff2'],
  ['site/fonts/ibm-plex-mono-latin-400-normal.woff2', 'fonts/ibm-plex-mono-latin-400-normal.woff2'],
  ['site/fonts/ibm-plex-mono-latin-ext-400-normal.woff2', 'fonts/ibm-plex-mono-latin-ext-400-normal.woff2'],
  ['site/fonts/Geist-OFL.txt', 'fonts/Geist-OFL.txt'],
  ['site/fonts/IBM-Plex-Mono-OFL.txt', 'fonts/IBM-Plex-Mono-OFL.txt'],
  ['brand/mark.svg', 'brand/mark.svg'],
  ['brand/wordmark.svg', 'brand/wordmark.svg'],
]);

/** In the source, the page links repository files as ../FILE; the published page links them on GitHub instead. */
export function publishedHtml(html) {
  return html.replaceAll('"../brand/', '"brand/').replaceAll('href="../', 'href="' + REPOSITORY);
}

async function regularFile(path, label) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (await realpath(path)) !== path)
    throw Error('Refusing non-regular or linked site source: ' + label);
}

async function emptyOutput(project, target) {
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
}

export async function build(project) {
  const target = resolve(project, 'dist');
  if (relative(project, target) !== 'dist') throw Error('Refusing build cleanup outside the project output directory');
  for (const [source] of SITE_FILES) await regularFile(resolve(project, source), source);
  await emptyOutput(project, target);
  for (const [source, name] of SITE_FILES) {
    const from = resolve(project, source),
      to = resolve(target, name);
    await mkdir(dirname(to), { recursive: true });
    if (name === 'index.html') await writeFile(to, publishedHtml(await readFile(from, 'utf8')));
    else await copyFile(from, to);
  }
  await writeFile(resolve(target, '.nojekyll'), '');
}

// Build only when run as a script, not when imported for its build function.
const direct = (() => {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (direct) {
  await build(await realpath(process.cwd()));
  console.log('Built the product site in dist/.');
}
