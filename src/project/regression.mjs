// The regression rule: every changed behavior file is referenced by an added or changed test that a required check runs, or a
// person exempted it. A reference is evidence that the test exercises the file, not proof. A test file changed only by
// deleting code, reformatting, reordering, renaming or moving tests keeps the tests there were and adds none, so it is no
// evidence; nor is one Chalko could not compare with its earlier version, which leaves the rule undecided rather than met.
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { blobAt, changedSince, deletedSince, git, presentAt } from '../platform/git.mjs';
import { behaviorHash, onlyDocstringsDiffer, onlyTypesDiffer } from './behavior.mjs';
import { CONFIG_FILE, readConfig } from './config.mjs';
import { checkEntries, checkTargetFiles } from './protection.mjs';
import { loadedThroughEntries, moduleImports } from './module-graph.mjs';
import { readsAnnotations, takesName, typeChange } from './python-types.mjs';
import { pythonModules, testRuns } from './test-runs.mjs';
import { TEST_FILE, testFiles } from './test-files.mjs';
import { exemptPaths } from './exempt-paths.mjs';
import { checkingPieces, newStatements, recordedTestPieces, testPieces } from './test-expectations.mjs';

const clip = (v, n) => {
  const s = String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const HARNESS_PRIVATE = /^(?:\.chalko|\.claude|\.codex|\.agents)\//;

const BEHAVIOR_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|vue|svelte)$/i;
// TypeScript declaration files (.d.ts, .d.mts, .d.cts) and type tests (.test-d.ts) only describe types; they have no runtime
// behavior a test could exercise.
const DECLARATION_FILE = /\.(?:d|test-d)\.[cm]?tsx?$/i;
// What a test cannot exercise: a benchmark, and the settings of a test runner or linter, whose change is reported as that of a
// validator (validators.mjs).
const NO_BEHAVIOR =
  /\.bench\.[cm]?[jt]sx?$|(?:^|\/)(?:(?:eslint|prettier|vitest|jest|playwright)\.config|\.(?:eslint|prettier)rc)\.[cm]?[jt]s$/i;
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
  MAX_BASE_READS = 200,
  MAX_TYPE_FILES = 5000,
  MAX_TYPE_BYTES = 32 * 1048576,
  escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Files a person exempted from the regression rule (regressionTests.exempt in chalko.config.json, which the install pins).
 * Throws on a malformed list, so the rule is reported as not evaluated rather than met. */
export async function testExemptions(root) {
  const source = CONFIG_FILE;
  const config = await readConfig(root);
  const settings = config.regressionTests;
  if (settings === undefined) return [];
  return exemptPaths(settings, 'regressionTests', source);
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
/** The text of the first MAX_TESTS test files, within the size limits: null for one too large or unreadable. */
async function readTests(root, tests) {
  const texts = new Map();
  let budget = MAX_TEST_TOTAL;
  for (const t of tests.slice(0, MAX_TESTS)) {
    let text = null;
    try {
      const info = await stat(join(root, t));
      if (info.isFile() && info.size <= Math.min(MAX_TEST_BYTES, budget)) {
        text = await readFile(join(root, t), 'utf8');
        budget -= info.size;
      }
    } catch {}
    texts.set(t, text);
  }
  return texts;
}
/** A file's text at base, each path read once and at most MAX_BASE_READS in all: null when Git did not give it, which a file
 * not there and a read that failed both give (presentAt tells them apart), and undefined past the limit. */
function baseTexts(root, base, run) {
  const read = new Map();
  return path => {
    if (!base) return Promise.resolve(null);
    if (!read.has(path)) {
      if (read.size >= MAX_BASE_READS) return Promise.resolve(undefined);
      read.set(
        path,
        run(root, ['cat-file', 'blob', blobAt(base, path)]).catch(() => null),
      );
    }
    return read.get(path);
  };
}
/**
 * Splits the changed test files into those that add to what the tests check, those that only keep tests there were, and those
 * Chalko could not compare. A file adds when it has a statement, comments, layout and test titles aside, that is not old code
 * (newStatements): one the session's earlier test files had, or one of those cut down where it occurs fewer times now. Their
 * earlier versions are its own and those of the test files the session changed or deleted, where a moved test came from. A
 * relative path is read as the file it names, so an import that follows a moved file is the same statement. A test renamed,
 * emptied, cut down, reordered, reformatted, copied or moved, and a test file renamed, add nothing, and neither does code that
 * names nothing, such as assert.ok(true). A file whose earlier version
 * cannot be read, that is too large to read now, or whose comparison passes the matching budget is uncompared, with why: it is
 * no evidence, and the rule is not met on its account. A file is new only when the snapshot did not hold it or Git lists it as
 * not at base: a read that failed is a version that cannot be read. Without every earlier version, or without the list of
 * deleted test files, a file that adds code may have it from one Chalko could not read, so it is uncompared too; one that
 * adds nothing still adds nothing.
 * @returns {Promise<{ adding: string[], preserved: string[], uncompared: { file: string, reason: 'unread' | 'budget' }[] }>}
 */
async function newTests(root, tests, texts, { snapshot, base, hashes, run, earlier }) {
  const files = snapshot?.files ?? null;
  const deleted = files
    ? Object.keys(files).filter(path => TEST_FILE.test(path) && isSnapshotPath(path) && !Object.hasOwn(hashes, path))
    : await deletedSince(root, base, run).then(
        list => list.filter(path => TEST_FILE.test(path)),
        () => null,
      );
  // The statements each file had when the session started: none when it is new, null when they cannot be read.
  const own = new Map();
  const read = new Map();
  for (const path of new Set([...tests, ...(deleted ?? [])])) {
    const kept = files && !Object.hasOwn(files, path) ? [] : recordedTestPieces(snapshot?.tests, path);
    if (kept) own.set(path, kept);
    else read.set(path, await earlier(path));
  }
  // A file the snapshot held was there at the prompt, whatever Git says of the commit before it.
  const failed = files ? [] : [...read].filter(([, text]) => text === null).map(([path]) => path);
  const present = failed.length ? await presentAt(root, base, failed, run).catch(() => new Set(failed)) : new Set();
  for (const [path, text] of read)
    own.set(
      path,
      typeof text === 'string' ? testPieces(text, path) : failed.includes(path) && !present.has(path) ? [] : null,
    );
  const incomplete = deleted === null || [...own.values()].includes(null);
  const now = new Map(
    tests
      .filter(path => typeof texts.get(path) === 'string')
      .map(path => [path, checkingPieces(texts.get(path), path)]),
  );
  // A file whose earlier version cannot be read is not told, while what it has now is there for the others.
  const told = [...now.keys()].filter(path => own.get(path) !== null);
  const verdicts = newStatements(
    [...own.values()].flatMap(pieces => pieces ?? []),
    told.map(path => now.get(path)),
    [...now.keys()].filter(path => own.get(path) === null).flatMap(path => now.get(path)),
  );
  const verdict = new Map(told.map((path, i) => [path, verdicts[i]]));
  const adding = [];
  const preserved = [];
  const uncompared = [];
  for (const path of tests) {
    if (own.get(path) === null || !now.has(path)) uncompared.push({ file: path, reason: 'unread' });
    else if (verdict.get(path) === null) uncompared.push({ file: path, reason: 'budget' });
    else if (verdict.get(path) && incomplete) uncompared.push({ file: path, reason: 'unread' });
    else (verdict.get(path) ? adding : preserved).push(path);
  }
  return { adding, preserved, uncompared };
}
/** For each changed behavior file, the added or changed test files that reference it: a resolved JS/TS import, a named path or module
 * path, or for Go a _test.go file in the same package directory; or one that loads it through the entry of its package. A reference
 * is evidence the test exercises the file, not proof. texts holds each test file's text (readTests), loaded what each loads. */
function referencedFiles(texts, behavior, { loaded, packages }, files) {
  const imports = moduleImports([...new Set([...texts.keys(), ...behavior])], f => texts.get(f) ?? '', packages, files),
    python = new Map([...texts].filter(([t]) => /\.py$/i.test(t)).map(([t, text]) => [t, pythonModules(text, t)]));
  const dir = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  return new Map(
    behavior.map(b => [
      b,
      [...texts]
        .filter(
          ([t, text]) =>
            (imports[t] ?? []).includes(b) ||
            loaded.get(t)?.has(b) ||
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
 *   behavior: string[], tests: string[], preserved?: string[], uncompared?: { file: string, reason: 'unread' | 'budget' }[],
 *   covered: string[], uncovered: string[], notRun?: string[], undecided?: string[], exempt: string[], layoutOnly?: string[],
 *   unrunTests?: string[], notRunTests?: Record<string, string[]>, runs?: Record<string, any> }>} tests are the added or
 *   changed test files that count as evidence; preserved the changed ones that add nothing (newTests), compared only when a
 *   behavior file needs a test; uncovered files
 *   have no referencing test; notRun files have one that no required check runs, as far as Chalko can read, and notRunTests
 *   names those tests for each of them; runs.unknownTests says a required check's selection could not be read, so one of them
 *   may run after all, and runs.unread says which; undecided files have no test that counts but one a check runs that Chalko
 *   could not compare, which uncompared names with why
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
  const earlier = baseTexts(root, base, run);
  // A change to comments or layout alone is not behavior: it needs no test, and a test changed that way is not a new one.
  const layoutOnly = await layoutOnlyChanges(root, paths, { manifest, snapshot, earlier });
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
  const changedTests = paths.filter(p => testSet.has(p)),
    behavior = paths.filter(
      p =>
        BEHAVIOR_FILE.test(p) &&
        !DECLARATION_FILE.test(p) &&
        !NO_BEHAVIOR.test(p) &&
        !testSet.has(p) &&
        !validators.has(p),
    );
  const exempted = behavior.filter(p => exempt.some(r => r.test(p))),
    required = behavior.filter(p => !exempted.includes(p));
  // Only a behavior file that needs a test makes the earlier test files worth reading.
  const texts = required.length && changedTests.length ? await readTests(root, changedTests) : new Map();
  const {
    adding: tests,
    preserved,
    uncompared,
  } = texts.size
    ? await newTests(root, changedTests, texts, { snapshot, base, hashes, run, earlier })
    : { adding: changedTests, preserved: [], uncompared: [] };
  const unsure = uncompared.map(({ file }) => file);
  const read = [...tests, ...unsure];
  const readable = new Map(read.filter(t => texts.has(t)).map(t => [t, texts.get(t) ?? '']));
  const project = manifest?.files ?? [];
  const referenced = read.length
    ? referencedFiles(readable, required, await loadedThroughEntries(root, project, readable.keys()), project)
    : new Map();
  // Unknown test selection provides no evidence that a test ran.
  const runs = entries
    ? await testRuns(root, { entries, tests: read })
    : list
      ? { run: new Set(), opaque: [discovery], unknownTests: true, unread: [discovery], locations: [], checks: [] }
      : null;
  const ran = t => !runs || runs.run.has(t),
    refs = p => referenced.get(p) ?? [],
    counted = p => refs(p).filter(t => !unsure.includes(t));
  // A file whose only running test Chalko could not compare is undecided: not covered, and not without a test either.
  const covered = required.filter(p => counted(p).some(ran)),
    undecided = required.filter(p => !covered.includes(p) && refs(p).some(ran)),
    uncovered = required.filter(p => !refs(p).length),
    notRun = required.filter(p => refs(p).length && !refs(p).some(ran));
  const unrunTests = tests.filter(t => !ran(t));
  const notRunTests = Object.fromEntries(notRun.map(p => [p, [...refs(p)].sort()]));
  return {
    status: !required.length
      ? 'not_needed'
      : uncovered.length || notRun.length || undecided.length
        ? 'missing'
        : 'covered',
    reason: null,
    source,
    behavior,
    tests,
    preserved,
    uncompared: uncompared.filter(({ file }) => ran(file) && undecided.some(p => refs(p).includes(file))),
    undecided,
    layoutOnly: [...layoutOnly].sort(),
    covered,
    uncovered,
    notRun,
    notRunTests,
    unrunTests,
    exempt: exempted,
    ...(runs
      ? {
          runs: {
            evaluated: true,
            opaque: runs.opaque,
            unknownTests: runs.unknownTests,
            unread: runs.unread,
            locations: runs.locations,
            checks: runs.checks,
          },
        }
      : {}),
  };
}
/** The changed paths whose behavior text (behavior.mjs) is the same as before, or that differ in types or Python docstrings
 * alone: from the snapshot's behavior hashes, or from the file at base when Git is the source. A file new since then, or in a
 * language behavior.mjs does not cover, is a real change. */
async function layoutOnlyChanges(root, paths, { manifest, snapshot, earlier }) {
  const out = new Set();
  let sources;
  const pythonSources = () => (sources ??= readPython(root, manifest?.files));
  for (const path of paths) {
    const now = manifest?.behaviorHashes ? manifest.behaviorHashes[path] : await currentBehavior(root, path);
    if (!now) continue;
    const compared = /\.(?:[cm]?ts|py)$/i.test(path);
    const text = snapshot && !compared ? null : await earlier(path);
    const committed = typeof text === 'string' ? behaviorHash(text, path) : null;
    const before = snapshot ? (snapshot.behavior?.[path] ?? null) : committed;
    // The snapshot holds a hash, not the text: Git's version stands for it where the two do the same.
    if (
      before === now ||
      (compared && before && before === committed && (await sameCode(root, path, text, pythonSources)))
    )
      out.add(path);
  }
  return out;
}
/** @param {() => Promise<Map<string, string> | null>} pythonSources see readPython */
async function sameCode(root, path, before, pythonSources) {
  try {
    const now = await readFile(join(root, path), 'utf8');
    if (onlyTypesDiffer(before, now, path) || onlyDocstringsDiffer(before, now, path)) return true;
    const change = typeChange(before, now, path);
    const sources = change && (await pythonSources());
    if (!change || !sources) return false;
    // Another file of the project can read the types, or take a name this one imported for them.
    return ![...sources].some(
      ([file, text]) =>
        readsAnnotations(text, file) ||
        (file !== path && /\.py$/i.test(file) && change.names.some(name => takesName(text, name))),
    );
  } catch {
    return false;
  }
}
/** The text of each Python file of the project, and of pyproject.toml, or null when the files are not known or not all within the
 * limits. */
async function readPython(root, files) {
  const paths = files?.filter(path => /(?:\.py|(?:^|\/)pyproject\.toml)$/i.test(path));
  if (!paths || paths.length > MAX_TYPE_FILES) return null;
  const texts = new Map();
  let budget = MAX_TYPE_BYTES;
  for (const path of paths) {
    const text = await readFile(join(root, path), 'utf8');
    budget -= text.length;
    if (budget < 0) return null;
    texts.set(path, text);
  }
  return texts;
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
