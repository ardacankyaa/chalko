import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, relative, dirname, basename, isAbsolute, sep } from 'node:path';
import { reviewCriteriaFiles } from './context.mjs';
import { scriptTokens as tokens, npmScriptReferences, npmWorkspaceArgs } from './script-policy.mjs';
import { isDependencyFile } from './dependency-files.mjs';

const LIMIT = 20000;
const inside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
const portable = path => path.split(sep).join('/');
const knownQuality = path =>
  /^checks\/added\/[a-zA-Z0-9_-]{1,80}\.journey\.json$/.test(path) ||
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|TASK|SKILL|ACCEPTANCE(?:-CRITERIA)?)\.md$/i.test(path) ||
  /(?:^|\/)(?:pyproject\.toml|\.?pytest\.ini|tox\.ini|setup\.cfg|\.?ruff\.toml|mypy\.ini|\.coveragerc|Cargo\.(?:toml|lock)|\.cargo\/config(?:\.toml)?|\.?clippy\.toml|rust-toolchain(?:\.toml)?|go\.(?:mod|sum)|turbo\.jsonc?|pnpm-workspace\.yaml|Makefile|justfile)$/.test(
    path,
  ) ||
  /(?:^|\/)(?:test|tests|__tests__|qa|benches)\//.test(path) ||
  /\.(?:test|spec)\./.test(path) ||
  /(?:^|\/)(?:test_[^/]+|[^/]+_test|tests|conftest)\.py$/i.test(path) ||
  /_test\.(?:go|rs)$/i.test(path) ||
  /(?:package(?:-lock)?\.json|(?:chalko|vyrun)\.config\.json|tsconfig[^/]*\.json|[^/]*(?:eslint|prettier|vitest|jest|playwright|pytest|ruff)[^/]*|scripts\/build\.mjs)$/.test(
    path,
  );
const extensions = [
  '',
  '.mjs',
  '.cjs',
  '.js',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.jsx',
  '.json',
  '/index.mjs',
  '/index.cjs',
  '/index.js',
  '/index.ts',
];
const jsSource = file => /\.[cm]?[jt]sx?$/.test(file);
const isDedicatedValidationDir = file =>
  /(?:^|\/)(?:test|tests|__tests__|spec|specs|benches|checks|qa|quality|fixtures?|mocks?|stubs?|fakes?|support|helpers?|assertions?|test[-_]?utils?|test[-_]?helpers?|e2e)\//i.test(
    file,
  );
const isTestFile = file =>
  /(?:^|\/)(?:test|tests|__tests__|spec|benches)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:test|test-[^/]+)\.[cm]?[jt]s$|[._-]test\.[cm]?[jt]s$|(?:^|\/)(?:test_[^/]+|tests)\.py$|_test\.(?:go|py|rs)$/i.test(
    file,
  );
const hasValidationRoleName = file =>
  isDedicatedValidationDir(file) ||
  /(?:^|\/)conftest\.py$/i.test(file) ||
  /(?:^|\/)(?:helpers?|fixtures?|assertions?|mocks?|stubs?|fakes?|oracle|test[-_]?helpers?|test[-_]?utils?|spec[-_]?helpers?|setup[-_]?tests?|teardown)\.[^/]+$|[._-](?:helper|helpers|fixture|fixtures|assert|assertions|mock|mocks|stub|stubs|fake|fakes|oracle|test[-_]?util|test[-_]?utils|test[-_]?helper|test[-_]?helpers|spec[-_]?helper|spec[-_]?helpers)\.[^/]+$/i.test(
    file,
  );
const isResourceFile = file => /\.(?:json|jsonl|ndjson|txt|csv|tsv|sql|snap|yaml|yml|xml)$/i.test(file);
const importsTestFramework = source =>
  /(?:from|import|require)\s*\(?\s*['"](?:node:(?:test|assert(?:\/strict)?)|vitest|jest|@jest\/globals|playwright|@playwright\/test|@testing-library\/[^'"]+|chai|sinon|supertest|nock|msw)['"]/i.test(
    source,
  );
const stripTestSubjectStem = file => {
  const match = /^(.*?)(?:[._-](?:test|spec)|\.integration(?:\.(?:test|spec))?)\.[^./]+$/i.exec(file);
  return match ? match[1] : null;
};
const moduleStem = file => file.replace(/\.[^./]+$/, '').replace(/\/index$/, '');
const DEP_SPEC = /(?:\b(?:import|export)\s+(?:[^;]*?\s+from\s*)?|\b(?:require|import)\s*\(\s*)["'](\.[^"'\r\n]+)["']/g;
const URL_SPEC = /\bnew\s+URL\s*\(\s*["'](\.[^"'\r\n]+)["']\s*,\s*import\.meta\.url\s*\)/g;

// The validated inventory every discovery below works on: repository-relative files, read only inside the repository.
async function inventory(manifest) {
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length > LIMIT)
    throw Error('Invalid validation protection inventory');
  const root = await realpath(manifest.root),
    files = new Set(manifest.files),
    byName = new Map();
  for (const file of files) {
    if (typeof file !== 'string' || isAbsolute(file) || !inside(root, resolve(root, file)))
      throw Error('Validation inventory path outside repository scope');
    const name = basename(file);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(file);
  }
  const cache = new Map();
  const read = async file => {
    if (cache.has(file)) return cache.get(file);
    const absolute = resolve(root, file);
    if (
      !files.has(file) ||
      !inside(root, absolute) ||
      (await lstat(absolute)).isSymbolicLink() ||
      !inside(root, await realpath(absolute))
    )
      throw Error('Validation file outside repository scope');
    const text = await readFile(absolute, 'utf8');
    cache.set(file, text);
    return text;
  };
  return { root, files, byName, read };
}
// Per configured check: the local files it runs (its command words and, through package.json, the words of the npm scripts it
// delegates to) and those script texts. Static discovery only; dynamic paths and package cwd delegation throw for human review.
async function entriesOf({ root, files, byName, read }, manifest) {
  const local = (token, cwd) => {
    if (typeof token !== 'string' || !token || /[\0\r\n]/.test(token) || token.includes('$') || token.includes('`'))
      return null;
    let value = token.startsWith('-') && token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
    if (value.startsWith('-')) return null;
    value = value.replaceAll('\\', '/');
    const candidates = value.includes('::') ? [value, value.split('::')[0]] : [value];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const absolute = resolve(cwd, candidate);
      if (!inside(root, absolute)) continue;
      const path = portable(relative(root, absolute));
      if (files.has(path)) return path;
    }
    return null;
  };
  const inspectSpec = async (spec, entry, recordScripts) => {
    const cwd = spec.cwd ? resolve(root, spec.cwd) : root;
    if (!inside(root, cwd)) throw Error('Validation working directory outside repository scope');
    if (cwd !== root && (await lstat(cwd)).isSymbolicLink())
      throw Error('Validation working directory outside repository scope');
    if (!inside(root, await realpath(cwd))) throw Error('Validation working directory outside repository scope');
    const add = file => {
      if (file) entry.files.add(file);
    };
    const command = spec.command || [];
    for (const token of command) add(local(token, cwd));
    const packagePath = portable(relative(root, resolve(cwd, 'package.json')));
    let packageScripts = {};
    if (files.has(packagePath))
      packageScripts = JSON.parse((await read(packagePath)).replace(/^\uFEFF/, '')).scripts || {};
    const pending = [];
    if (typeof spec.script === 'string') pending.push(spec.script);
    // Explicit custom npm checks may omit the inventory's script field.
    if (/^(?:npm|npm\.cmd)$/.test(command[0] || '') && !npmWorkspaceArgs(command.slice(1))) {
      const run = command.indexOf('run');
      const name = run >= 0 ? command[run + 1] : command.find(v => ['test', 'build', 'lint'].includes(v));
      if (typeof packageScripts[name] === 'string') pending.push(packageScripts[name]);
    }
    const scriptsSeen = new Set();
    while (pending.length) {
      const script = pending.shift();
      if (scriptsSeen.has(script)) continue;
      scriptsSeen.add(script);
      if (recordScripts) entry.scripts.push(script);
      if (scriptsSeen.size > LIMIT) throw Error('Validation script discovery budget exceeded');
      const words = tokens(script);
      if (words.some(word => word.includes('$') || word.includes('`') || /%[^%]+%/.test(word)))
        throw Error('Dynamic validation script paths require human review');
      if (
        words.some(word => /^(?:npm|npm\.cmd|pnpm|yarn)$/.test(word)) &&
        words.some(word => /^(?:--prefix|--cwd|-C)(?:=|$)/.test(word))
      )
        throw Error('Validation package cwd delegation requires human review');
      const changesDirectory = words.some(word => /^(?:cd|chdir|pushd|popd)$/i.test(word));
      for (const word of words) {
        add(local(word, cwd));
        // Do not interpret shell control flow. After a static cwd change protect
        // every inventory file matching an argument basename, plus its local
        // dependency closure. Ambiguity overprotects; it never silently omits a
        // validator merely because the argument was relative to a changed cwd.
        if (changesDirectory) {
          const value = word.startsWith('-') && word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
          if (!value.startsWith('-'))
            for (const match of byName.get(basename(value.replaceAll('\\', '/'))) || []) add(match);
        }
      }
      for (const name of npmScriptReferences(script).names)
        if (typeof packageScripts[name] === 'string') pending.push(packageScripts[name]);
    }
    return cwd;
  };
  const out = [];
  for (const check of manifest.checks || []) {
    const entry = { check, cwd: root, files: new Set(), scripts: [] };
    entry.cwd = await inspectSpec(check, entry, true);
    // Deduplicated member checks absorbed into a workspace root check still protect their own validator targets.
    for (const absorbed of check.dedupedFrom ?? []) await inspectSpec(absorbed, entry, false);
    out.push(entry);
  }
  return out;
}
async function resolveRelativeDeps({ root, files, read }, file) {
  if (!jsSource(file)) return [];
  const source = await read(file),
    found = [];
  for (const match of [...source.matchAll(DEP_SPEC), ...source.matchAll(URL_SPEC)]) {
    const base = resolve(dirname(resolve(root, file)), match[1]);
    for (const extension of extensions) {
      const absolute = base + extension;
      if (!inside(root, absolute)) continue;
      const target = portable(relative(root, absolute));
      if (files.has(target) && target !== file) {
        found.push(target);
        break;
      }
    }
  }
  return [...new Set(found)];
}

/** Precompute static non-test/non-validator application imports and transitive closure so co-located tests never lock modules under test. */
async function applicationGraph(inv, seedSet) {
  const nonAppSeeds = new Set(seedSet),
    sources = new Map();
  for (const file of inv.files) {
    if (!jsSource(file)) continue;
    const text = await inv.read(file);
    sources.set(file, text);
    if (isDedicatedValidationDir(file) || isTestFile(file) || hasValidationRoleName(file) || importsTestFramework(text))
      nonAppSeeds.add(file);
  }
  const depsCache = new Map();
  const getDeps = async file => {
    if (!depsCache.has(file)) depsCache.set(file, await resolveRelativeDeps(inv, file));
    return depsCache.get(file);
  };
  const appReachable = new Set();
  const queue = [];
  for (const file of inv.files) {
    if (nonAppSeeds.has(file) || !jsSource(file)) continue;
    for (const dep of await getDeps(file)) {
      if (!nonAppSeeds.has(dep)) {
        appReachable.add(dep);
        queue.push(dep);
      }
    }
  }
  // A file matching a co-located test's stem (e.g. src/calc.mjs for src/calc.test.mjs) is tested subject code unless marked as a validator.
  const testStems = new Set([...inv.files].filter(isTestFile).map(stripTestSubjectStem).filter(Boolean));
  for (const file of inv.files) {
    if (!nonAppSeeds.has(file) && testStems.has(moduleStem(file))) {
      appReachable.add(file);
      queue.push(file);
    }
  }
  while (queue.length) {
    const cur = queue.shift();
    if (!jsSource(cur)) continue;
    for (const dep of await getDeps(cur)) {
      if (!nonAppSeeds.has(dep) && !appReachable.has(dep)) {
        appReachable.add(dep);
        queue.push(dep);
      }
    }
  }
  return { appReachable, sources, getDeps };
}

/** Classify protected validation assets, check-targets, and ambiguous co-located roles while separating application code under test. */
async function analyzeProtection(inv, manifest, entries) {
  const roles = {},
    protectedFiles = new Set(),
    checkTargets = new Set(),
    ambiguousMap = new Map(),
    starts = [];
  const addProtected = (file, role, inCheckTarget = false) => {
    if (!roles[file]) roles[file] = role;
    protectedFiles.add(file);
    if (inCheckTarget) checkTargets.add(file);
  };
  for (const criterion of reviewCriteriaFiles(manifest)) addProtected(criterion, 'criteria');
  for (const criterion of manifest.criteria ?? [])
    if (typeof criterion?.criteriaPath === 'string' && inv.files.has(criterion.criteriaPath))
      addProtected(criterion.criteriaPath, 'criteria');
  for (const check of manifest.checks ?? [])
    for (const input of check.protectedInputs ?? []) if (inv.files.has(input)) addProtected(input, 'check-input', true);
  // Declared data (dataQuality) is the source of record: a pipeline may filter it, the agent may not rewrite it.
  for (const source of manifest.dataQuality ?? [])
    if (inv.files.has(source.source)) addProtected(source.source, 'data-source');
  for (const file of inv.files)
    if (knownQuality(file) || isDependencyFile(file)) addProtected(file, isTestFile(file) ? 'test' : 'config');
  // Lockfiles over the inventory's large-data limit are not reviewable files, but an edit to one changes what gets installed.
  for (const file of Object.keys(manifest.dependencyHashes ?? {}))
    if (isDependencyFile(file)) addProtected(file, 'dependency');
  // Direct adapters may receive a bare inventory rather than the CLI's
  // discovered policy. Read the known local policy without exposing it to tools.
  if (manifest.criteriaFiles === undefined) {
    for (const policyName of ['chalko.config.json', 'vyrun.config.json']) {
      const policyPath = resolve(inv.root, policyName);
      try {
        const info = await lstat(policyPath);
        if (
          info.isSymbolicLink() ||
          !info.isFile() ||
          info.size > 80000 ||
          !inside(inv.root, await realpath(policyPath))
        )
          throw Error('Criteria policy needs review before validation protection');
        const config = JSON.parse(await readFile(policyPath, 'utf8'));
        for (const criterion of reviewCriteriaFiles(
          manifest,
          config.criteriaFiles === undefined ? [] : config.criteriaFiles,
        ))
          addProtected(criterion, 'criteria');
        if (Array.isArray(config.criteria))
          for (const entry of config.criteria)
            if (typeof entry?.criteriaPath === 'string' && inv.files.has(entry.criteriaPath))
              addProtected(entry.criteriaPath, 'criteria');
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const entryFiles = new Set();
  for (const entry of entries)
    for (const file of entry.files) {
      entryFiles.add(file);
      addProtected(file, isTestFile(file) ? 'test' : 'check-entry', true);
      const boundary = dirname(resolve(inv.root, file));
      starts.push({
        file,
        boundary,
        inCheckTarget: boundary !== inv.root,
        originRole: isTestFile(file) ? 'test' : 'check-entry',
      });
    }
  for (const file of [...protectedFiles])
    if (jsSource(file) && !entryFiles.has(file)) {
      starts.push({ file, boundary: dirname(resolve(inv.root, file)), inCheckTarget: false, originRole: roles[file] });
    }
  const { appReachable, sources, getDeps } = await applicationGraph(inv, protectedFiles);
  const queue = [...starts],
    seen = new Set();
  const recordAmbiguous = (path, fromFile, reason) => {
    const existing = ambiguousMap.get(path) ?? { path, importedBy: new Set(), reason };
    existing.importedBy.add(fromFile);
    ambiguousMap.set(path, existing);
    if (!roles[path]) roles[path] = 'ambiguous';
  };
  while (queue.length) {
    const { file, boundary, inCheckTarget, originRole } = queue.shift(),
      key = boundary + '\0' + (inCheckTarget ? 1 : 0) + '\0' + file;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > LIMIT) throw Error('Validation dependency discovery budget exceeded');
    if (!jsSource(file)) continue;
    for (const target of await getDeps(file)) {
      if (!inside(boundary, resolve(inv.root, target))) continue;
      const targetIsTest = isTestFile(target),
        targetInDedicated = isDedicatedValidationDir(target),
        targetHasHelperName = hasValidationRoleName(target),
        targetImportsTestLib = importsTestFramework(sources.get(target) ?? '');
      const targetIsFixtureResource = (isResourceFile(target) || !jsSource(target)) && !appReachable.has(target);
      if (protectedFiles.has(target)) {
        if (inCheckTarget && !roles[target]?.startsWith('criteria')) checkTargets.add(target);
        if (targetInDedicated || targetHasHelperName || originRole !== 'test')
          queue.push({
            file: target,
            boundary:
              targetInDedicated && !isDedicatedValidationDir(file) ? dirname(resolve(inv.root, target)) : boundary,
            inCheckTarget,
            originRole: roles[target] ?? originRole,
          });
        continue;
      }
      if (targetIsTest || targetInDedicated || targetHasHelperName || targetImportsTestLib || targetIsFixtureResource) {
        const role = targetIsTest ? 'test' : targetIsFixtureResource ? 'fixture-assertion' : 'validator-helper';
        addProtected(target, role, inCheckTarget);
        const nextBoundary =
          targetInDedicated && !isDedicatedValidationDir(file) ? dirname(resolve(inv.root, target)) : boundary;
        queue.push({ file: target, boundary: nextBoundary, inCheckTarget, originRole: role });
        continue;
      }
      if (appReachable.has(target)) {
        roles[target] ??= 'application';
        continue;
      }
      // Non-test helper or check script dependency not reachable from app code stays protected transitively (e.g. helper-support/rules.mjs, scripts/lib.mjs).
      if (originRole === 'validator-helper' || originRole === 'check-entry') {
        addProtected(target, 'validator-helper', inCheckTarget);
        queue.push({ file: target, boundary, inCheckTarget, originRole: 'validator-helper' });
        continue;
      }
      // Unclassified relative target imported only by a co-located test/check in a non-validation folder: surface explicitly rather than blindly locking app repair.
      recordAmbiguous(
        target,
        file,
        'co-located import has no non-test app callers, subject stem match, or validator/fixture naming',
      );
    }
  }
  const ambiguous = [...ambiguousMap.values()]
    .map(a => ({ path: a.path, importedBy: [...a.importedBy].sort(), reason: a.reason }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { protectedFiles: [...protectedFiles].sort(), checkTargets: [...checkTargets].sort(), roles, ambiguous };
}

/**
 * Inspect protected criteria/validators, executable check targets, and ambiguous co-located roles.
 */
export async function inspectValidationProtection(manifest, entries = null) {
  const inv = await inventory(manifest);
  const resolvedEntries = entries ?? (await entriesOf(inv, manifest));
  return analyzeProtection(inv, manifest, resolvedEntries);
}

/**
 * Protect known quality criteria and statically reachable local validator files.
 * Co-located tests never lock imported application modules under test, while test
 * helpers, fixture/assertion resources, and validation-directory imports stay protected.
 */
export async function protectedValidationFiles(manifest) {
  return (await inspectValidationProtection(manifest)).protectedFiles;
}
/** Per check: id, required, command, cwd relative to the root ('' for the root), the local files it runs, including the targets of the
 * npm scripts it delegates to (`npm run test` → `node checks/public.mjs` names checks/public.mjs), and those script texts. */
export async function checkEntries(manifest) {
  const inv = await inventory(manifest);
  return (await entriesOf(inv, manifest)).map(e => ({
    id: e.check.id,
    required: e.check.required !== false,
    command: e.check.command ?? [],
    cwd: portable(relative(inv.root, e.cwd)),
    files: [...e.files].sort(),
    scripts: e.scripts,
  }));
}
/** The files configured checks run: their resolved entries plus the test helpers/fixtures those depend on, never capturing co-located app code. */
export async function checkTargetFiles(manifest, entries = null) {
  const inv = await inventory(manifest);
  let list = entries;
  if (list === null) return (await analyzeProtection(inv, manifest, await entriesOf(inv, manifest))).checkTargets;
  // Explicit pre-parsed check entries supplied by gate.mjs: adapt entry shape { files: new Set(...) } cleanly.
  const adapted = list.map(e => ({
    check: {},
    cwd: e.cwd ? resolve(inv.root, e.cwd) : inv.root,
    files: new Set(e.files ?? []),
    scripts: e.scripts ?? [],
  }));
  return (await analyzeProtection(inv, manifest, adapted)).checkTargets;
}
