// The regression rule: every changed behavior file is referenced by an added or changed test that a required check runs, or a
// person exempted it. A reference is evidence that the test exercises the file, not proof.
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { blobAt, changedSince, git } from '../platform/git.mjs';
import { behaviorHash } from './behavior.mjs';
import { CONFIG_FILE, readConfig } from './config.mjs';
import { checkEntries, checkTargetFiles } from './protection.mjs';
import { moduleImports } from './repository.mjs';
import { pythonModules, testRuns } from './test-runs.mjs';
import { TEST_FILE, testFiles } from './test-files.mjs';

const clip = (v, n) => {
  const s = String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const HARNESS_PRIVATE = /^(?:\.chalko|\.claude|\.codex|\.agents)\//;

const BEHAVIOR_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|vue|svelte)$/i;
// TypeScript declaration files (.d.ts, .d.mts, .d.cts) only describe types; they have no runtime behavior a test could exercise.
const DECLARATION_FILE = /\.d\.[cm]?ts$/i;
export const isSnapshotPath = path =>
  typeof path === 'string' &&
  path.length > 0 &&
  !/[\\:\x00]/.test(path) &&
  !path.split('/').some(p => !p || p === '.' || p === '..') &&
  !HARNESS_PRIVATE.test(path);
const isEvidencePath = path => isSnapshotPath(path) && (TEST_FILE.test(path) || BEHAVIOR_FILE.test(path));

const MAX_TEST_BYTES = 1048576,
  MAX_TEST_TOTAL = 8 * 1048576,
  MAX_TESTS = 500,
  MAX_EXEMPT = 100,
  MAX_BASE_READS = 200,
  escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** regressionTests.exempt glob → RegExp: `**\/` any directories, `**` anything, `*` within one segment, `?` one character. */
export const exemptPattern = glob =>
  new RegExp(
    '^' +
      glob
        .split(/(\*\*\/|\*\*|\*|\?)/)
        .map(p =>
          p === '**/' ? '(?:.*/)?' : p === '**' ? '.*' : p === '*' ? '[^/]*' : p === '?' ? '[^/]' : escapeRegExp(p),
        )
        .join('') +
      '$',
  );
/** Files a person exempted from the regression rule (regressionTests.exempt in chalko.config.json, which the install pins).
 * Throws on a malformed list, so the rule is reported as not evaluated rather than met. */
export async function testExemptions(root) {
  const source = CONFIG_FILE;
  const config = await readConfig(root);
  const settings = config.regressionTests;
  if (settings === undefined) return [];
  if (
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings) ||
    Object.keys(settings).some(key => key !== 'exempt')
  )
    throw Error('regressionTests in ' + source + ' must be an object whose only key is exempt');
  const list = settings.exempt;
  if (list === undefined) return [];
  if (
    !Array.isArray(list) ||
    list.length > MAX_EXEMPT ||
    list.some(g => typeof g !== 'string' || !g || g.length > 200 || g.includes('\0'))
  )
    throw Error('regressionTests.exempt in ' + source + ' must be an array of at most ' + MAX_EXEMPT + ' path globs');
  return list.map(exemptPattern);
}
/** Whether a test's text names a behavior file: its path (with or without extension, multi-segment paths only), its Python module
 * path, or for class-per-file languages its file stem as a whole word (Foo.java in FooTest.java). JS/TS imports are resolved separately. */
function namesFile(text, file, python = { absolute: new Set(), relative: new Set() }) {
  const stem = file.replace(/\.[^./]+$/, ''),
    forms = [file, ...(stem.includes('/') ? [stem] : [])],
    key = stem
      .replace(/\/__init__$/, '')
      .split('/')
      .pop();
  if (!key || !text.includes(key)) return false;
  if (forms.some(f => new RegExp('(?:^|[^\\w.-])' + escapeRegExp(f) + '(?![\\w-]|/\\w)').test(text))) return true;
  if (/\.py$/i.test(file)) {
    const dotted = stem
      .replace(/\/__init__$/, '')
      .split('/')
      .join('.');
    if (python.relative.has(dotted)) return true;
    return [...python.absolute].some(m => dotted === m || dotted.endsWith('.' + m));
  }
  const name = stem.split('/').pop();
  return (
    /\.(?:java|kt|cs|swift|rs|rb|php)$/i.test(file) &&
    name.length >= 4 &&
    new RegExp('\\b' + escapeRegExp(name) + '\\b').test(text)
  );
}
/** For each changed behavior file, the added or changed test files that reference it: a resolved JS/TS import, a named path or module
 * path, or for Go a _test.go file in the same package directory. A reference is evidence the test exercises the file, not proof. */
async function referencedFiles(root, tests, behavior) {
  const texts = new Map();
  let budget = MAX_TEST_TOTAL;
  for (const t of tests.slice(0, MAX_TESTS)) {
    let text = '';
    try {
      const info = await stat(join(root, t));
      if (info.isFile() && info.size <= Math.min(MAX_TEST_BYTES, budget)) {
        text = await readFile(join(root, t), 'utf8');
        budget -= info.size;
      }
    } catch {}
    texts.set(t, text);
  }
  const imports = moduleImports([...new Set([...texts.keys(), ...behavior])], f => texts.get(f) ?? ''),
    python = new Map([...texts].filter(([t]) => /\.py$/i.test(t)).map(([t, text]) => [t, pythonModules(text, t)]));
  const dir = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  return new Map(
    behavior.map(b => [
      b,
      [...texts]
        .filter(
          ([t, text]) =>
            (imports[t] ?? []).includes(b) ||
            (/\.go$/i.test(b) && /_test\.go$/i.test(t) && dir(t) === dir(b)) ||
            namesFile(text, b, python.get(t)),
        )
        .map(([t]) => t),
    ]),
  );
}
/**
 * Changed paths come from the snapshot when there is one (taken before the prompt, or carried from the last evaluation), else from
 * Git since base. Deleted files do not count. Check targets are validators, not behavior files: with the inventory they are
 * resolved through package.json scripts, so `npm run test` → `node checks/public.mjs` makes checks/public.mjs one. A referencing
 * test counts only when a required check runs it, as far as test-runs.mjs can read that. With neither manifest nor checks there is
 * no check list to read, so every referencing test counts.
 * @param {string} root
 * @param {{ base?: string | null, checks?: Record<string, any>[], manifest?: Record<string, any> | null, hashes?: Record<string, string>,
 *   snapshot?: Record<string, any> | null }} request
 * @param {(cwd: string, args: string[]) => Promise<string>} [run] runs Git
 * @returns {Promise<{ status: 'not_needed' | 'covered' | 'missing' | 'unknown', reason?: string | null, source?: string,
 *   behavior: string[], tests: string[], covered: string[], uncovered: string[], notRun?: string[], exempt: string[],
 *   layoutOnly?: string[], unrunTests?: string[], runs?: Record<string, any> }>} uncovered files have no referencing test;
 *   notRun files have one that no required check runs
 */
export async function regressionCoverage(
  root,
  { base, checks, manifest = null, hashes = {}, snapshot = null },
  run = git,
) {
  const none = { behavior: [], tests: [], covered: [], uncovered: [], exempt: [] },
    source = snapshot ? 'prompt' : 'git';
  if (!snapshot && !base)
    return {
      status: 'unknown',
      reason: 'no Git commit baseline (not a Git repository or no commit yet) and no matching pre-prompt snapshot',
      source,
      ...none,
    };
  let paths, exempt;
  if (snapshot)
    paths = Object.keys(hashes)
      .filter(p => isEvidencePath(p) && snapshot.files[p] !== hashes[p])
      .sort();
  else
    try {
      paths = (await changedSince(root, base, run)).filter(isEvidencePath);
    } catch (error) {
      return { status: 'unknown', reason: 'Git diff failed (' + clip(error.message, 160) + ')', source, ...none };
    }
  // A change to comments or layout alone is not behavior: it needs no test, and a test changed that way is not a new one.
  const layoutOnly = await layoutOnlyChanges(root, paths, { manifest, snapshot, base, run });
  paths = paths.filter(path => !layoutOnly.has(path));
  try {
    exempt = await testExemptions(root);
  } catch (error) {
    return { status: 'unknown', reason: clip(error.message, 200), source, ...none };
  }
  const list = manifest?.checks ?? checks,
    validators = new Set(
      (list ?? []).flatMap(c => c.command ?? []).map(a => String(a).replaceAll('\\', '/').replace(/^\.\//, '')),
    );
  let entries = null,
    discovery = null;
  if (list)
    try {
      entries = manifest
        ? await checkEntries({ ...manifest, root: manifest.root ?? root })
        : await argvEntries(root, list);
      for (const f of manifest
        ? await checkTargetFiles({ ...manifest, root: manifest.root ?? root }, entries)
        : entries.flatMap(e => e.files))
        validators.add(f);
    } catch (error) {
      entries = null;
      discovery = 'check discovery failed (' + clip(error.message, 160) + ')';
    }
  // A module named like a Node test, such as test-runs.mjs, is behavior unless its text is a test (test-files.mjs).
  const testSet = await testFiles(root, paths, {
    runByCheck: new Set(entries ? entries.flatMap(entry => entry.files) : validators),
  });
  const tests = paths.filter(p => testSet.has(p)),
    behavior = paths.filter(
      p => BEHAVIOR_FILE.test(p) && !DECLARATION_FILE.test(p) && !testSet.has(p) && !validators.has(p),
    );
  const exempted = behavior.filter(p => exempt.some(r => r.test(p))),
    required = behavior.filter(p => !exempted.includes(p));
  const referenced = required.length && tests.length ? await referencedFiles(root, tests, required) : new Map();
  // Unknown test selection provides no evidence that a test ran.
  const runs = entries
    ? await testRuns(root, { entries, tests })
    : list
      ? { run: new Set(), opaque: [discovery], locations: [], checks: [] }
      : null;
  const ran = t => !runs || runs.run.has(t),
    refs = p => referenced.get(p) ?? [];
  const covered = required.filter(p => refs(p).some(ran)),
    uncovered = required.filter(p => !refs(p).length),
    notRun = required.filter(p => refs(p).length && !refs(p).some(ran));
  const unrunTests = tests.filter(t => !ran(t));
  return {
    status: !required.length ? 'not_needed' : uncovered.length || notRun.length ? 'missing' : 'covered',
    reason: null,
    source,
    behavior,
    tests,
    layoutOnly: [...layoutOnly].sort(),
    covered,
    uncovered,
    notRun,
    unrunTests,
    exempt: exempted,
    ...(runs ? { runs: { evaluated: true, opaque: runs.opaque, locations: runs.locations, checks: runs.checks } } : {}),
  };
}
/** The changed paths whose behavior text (behavior.mjs) is the same as before: from the snapshot's behavior hashes, or from the
 * file at base when Git is the source. A file new since then, or in a language behavior.mjs does not cover, is a real change. */
async function layoutOnlyChanges(root, paths, { manifest, snapshot, base, run }) {
  const out = new Set();
  let reads = 0;
  for (const path of paths) {
    const now = manifest?.behaviorHashes ? manifest.behaviorHashes[path] : await currentBehavior(root, path);
    if (!now) continue;
    let before = null;
    if (snapshot) before = snapshot.behavior?.[path] ?? null;
    else if (base && reads++ < MAX_BASE_READS)
      before = await run(root, ['cat-file', 'blob', blobAt(base, path)]).then(
        text => behaviorHash(text, path),
        () => null,
      );
    if (before === now) out.add(path);
  }
  return out;
}
async function currentBehavior(root, path) {
  try {
    return behaviorHash(await readFile(join(root, path), 'utf8'), path);
  } catch {
    return null;
  }
}
// Without the inventory (direct callers and tests): each check's argv words that are existing files, and its npm script text.
async function argvEntries(root, checks) {
  const out = [];
  for (const c of checks) {
    const cwd = c.cwd ? relative(root, resolve(root, c.cwd)).split(sep).join('/') : '',
      files = [];
    for (const a of c.command ?? []) {
      const p = join(root, cwd, String(a));
      try {
        if (!relative(root, p).startsWith('..') && (await stat(p)).isFile())
          files.push(relative(root, p).split(sep).join('/'));
      } catch {}
    }
    out.push({
      id: c.id,
      required: c.required !== false,
      command: c.command ?? [],
      cwd,
      files,
      scripts: typeof c.script === 'string' ? [c.script] : [],
    });
  }
  return out;
}
