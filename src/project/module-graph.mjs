// Which project files a test loads. A test names the modules it imports; one that uses a package through its public entry, as
// require('../') and import tomli do, exercises the modules that entry loads, and its text names none of them.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { blankPython } from './behavior.mjs';
import { TEST_FILE } from './test-files.mjs';
import { withoutComments } from './test-text.mjs';

/** @typedef {'import' | 'require'} Loader how a module is loaded: a package can give each its own entry */
/** @typedef {Record<Loader, string[]>} Entry */
/** @typedef {{ folder: string, name: string | null, main: string[], entry: Entry, subpaths: Map<string, Entry> }} Package */

const MODULE_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const SPECIFIER = /\b(from|import|require)\s*\(?\s*['"]([^'"\n]{1,300})['"]/g;
// A path that ends so is a folder's, never lib.js beside it.
const FOLDER = /(?:^|\/)\.{0,2}$/;
const ALIAS = /^[@~#]\//;
const PACKAGE_FILE = /(?:^|\/)package\.json$/;
const PYTHON = /\.py$/i;

// What following entries may read for one evaluation. A module past it is not known to be loaded, so its change still needs a
// test that names it.
const MAX_FILE_BYTES = 1048576;
const MAX_READ_BYTES = 32 * 1048576;
const MAX_READ_FILES = 5000;

const folderOf = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const nameOf = path => path.slice(path.lastIndexOf('/') + 1);

/** The project path a relative one leads to from a folder, or null outside the project. '' is the project's root. */
function resolvePath(folder, path) {
  const out = [];
  for (const part of (folder + '/' + path).split('/')) {
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

/** Module files by their path without its extension; an index file also by its folder, which is '' at the root. */
function moduleKeys(files) {
  const byKey = new Map();
  const add = (key, file) => byKey.set(key, [...(byKey.get(key) ?? []), file]);
  for (const file of files.filter(f => MODULE_SOURCE.test(f))) {
    add(file.replace(/\.[^./]+$/, ''), file);
    if (/^index\.[^.]+$/.test(nameOf(file))) add(folderOf(file), file);
  }
  return byKey;
}

/**
 * Finds the files a specifier in a module stands for. Relative ones resolve exactly (with or without an extension or /index), a
 * folder with a package.json to its main module, and a package's own name to its entry for the loader. With any, other specifiers match by trailing
 * path segments after an alias prefix such as "@/" or "~/", so "@/domain/lists" finds src/domain/lists.ts; without it, those
 * with an alias prefix do.
 * @param {string[]} files
 * @param {Package[]} [packages]
 */
function resolver(files, packages = []) {
  const exact = new Set(files);
  const byKey = moduleKeys(files);
  const byName = new Map();
  for (const key of byKey.keys()) {
    const name = nameOf(key);
    byName.set(name, [...(byName.get(name) ?? []), key]);
  }
  const byFolder = new Map(packages.map(entry => [entry.folder, entry]));
  const at = (path, folder = false) => {
    if (path === null) return [];
    if (path && exact.has(path) && !folder) return [path];
    // As Node.js resolves it: lib.js, then the folder lib by its package.json, then lib/index.js.
    const found = byKey.get(path);
    const own = byFolder.get(path)?.main;
    const module = found?.filter(file => folderOf(file) !== path) ?? [];
    if (module.length && !folder) return module;
    if (own) return own;
    if (folder) return found?.filter(file => folderOf(file) === path) ?? [];
    return found ?? byKey.get(path.replace(/\.[^./]+$/, '')) ?? [];
  };
  return (file, { specifier, loader }, any = false) => {
    if (specifier.startsWith('.')) return at(resolvePath(folderOf(file), specifier), FOLDER.test(specifier));
    for (const entry of packages) {
      if (!entry.name) continue;
      if (specifier === entry.name) return entry.entry[loader];
      if (specifier.startsWith(entry.name + '/')) {
        const rest = '.' + specifier.slice(entry.name.length);
        return entry.subpaths.get(rest)?.[loader] ?? at(resolvePath(entry.folder, rest));
      }
    }
    const rest = specifier.replace(ALIAS, '').replace(/\/$/, '');
    if (!rest || (!any && !ALIAS.test(specifier))) return [];
    return (byName.get(nameOf(rest)) ?? [])
      .filter(key => key === rest || key.endsWith('/' + rest))
      .flatMap(key => byKey.get(key));
  };
}

/** @returns {{ specifier: string, loader: Loader }[]} what a module imports outside its comments, and how */
const specifiersIn = (text, path) =>
  [...withoutComments(text, path).matchAll(SPECIFIER)].map(([, word, specifier]) => ({
    specifier,
    loader: word === 'require' ? 'require' : 'import',
  }));

/**
 * The files each JS/TS module of the list imports, its own specifiers matched as resolver does with any.
 * @param {string[]} files
 * @param {(file: string) => string} read
 * @param {Package[]} [packages]
 * @param {string[]} [others] files of the project a specifier can stand for instead
 */
export function moduleImports(files, read, packages, others = []) {
  const resolve = resolver([...new Set([...files, ...others])], packages);
  const result = {};
  for (const file of files.filter(f => MODULE_SOURCE.test(f))) {
    const found = new Set(specifiersIn(read(file), file).flatMap(specifier => resolve(file, specifier, true)));
    found.delete(file);
    if (found.size) result[file] = [...found].sort();
  }
  return result;
}

// The conditions Node.js takes from exports, beside the one of the loader.
const CONDITIONS = ['node', 'node-addons', 'module-sync', 'default'];
/** The path that a value of exports gives a loader, the first condition that holds deciding as in Node.js, or null. */
function exportedPath(value, loader) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value)) {
    if (!Array.isArray(value) && key !== loader && !CONDITIONS.includes(key)) continue;
    const path = exportedPath(inner, loader);
    if (path !== null) return path;
  }
  return null;
}

/**
 * Each package.json's folder, name and entries, as far as its fields lead to files of the project.
 * @param {string[]} files
 * @param {(file: string) => Promise<string>} read
 */
export async function readPackages(files, read) {
  const exact = new Set(files);
  const byKey = moduleKeys(files);
  /** @type {Package[]} */
  const packages = [];
  for (const path of files.filter(file => PACKAGE_FILE.test(file))) {
    const folder = folderOf(path);
    let data = null;
    try {
      data = JSON.parse(await read(path));
    } catch {}
    if (!data || typeof data !== 'object') continue;
    const target = value => {
      const file = typeof value === 'string' && !value.includes('*') ? resolvePath(folder, value) : null;
      if (file === null) return [];
      return exact.has(file) && MODULE_SOURCE.test(file) ? [file] : (byKey.get(file.replace(/\.[cm]?js$/, '')) ?? []);
    };
    const { exports: given } = data;
    const paths = given && typeof given === 'object' && Object.keys(given).some(key => key.startsWith('.'));
    const built = Boolean(given || data.main || data.module);
    // An entry can be a build's output, which is not in the project: its source is then the package's other entry, or the index
    // of the package or of its folder. One that is in the project and no module, such as a JSON file, loads nothing.
    const missing = value => !value || (typeof value === 'string' && !exact.has(resolvePath(folder, value) ?? ''));
    const orSource = (found, other = []) => {
      if (!found.length) found = other;
      for (const place of built ? ['', 'src', 'lib'] : [''])
        if (!found.length) found = byKey.get(resolvePath(folder, place)) ?? [];
      return found;
    };
    // A folder is loaded by main, whatever exports says; so is a package without exports.
    const main = target(data.main).length || !missing(data.main) ? target(data.main) : orSource(target(data.module));
    const entryOf = value => ({
      import: target(exportedPath(value, 'import')),
      require: target(exportedPath(value, 'require')),
    });
    const dot = paths ? given['.'] : given;
    const own = entryOf(dot);
    const chosen = (loader, other) =>
      missing(exportedPath(dot, loader)) ? orSource(own[loader], own[other]) : own[loader];
    const entry = given
      ? { import: chosen('import', 'require'), require: chosen('require', 'import') }
      : { import: main, require: main };
    /** @type {Map<string, Entry>} */
    const subpaths = new Map(
      (paths ? Object.keys(given) : []).filter(key => key !== '.').map(key => [key, entryOf(given[key])]),
    );
    packages.push({ folder, name: typeof data.name === 'string' ? data.name : null, main, entry, subpaths });
  }
  return packages;
}

// A folder with one of these is a Python project's, and so are the packages and modules right in it or in its src.
const PYTHON_PROJECT = ['pyproject.toml', 'setup.py', 'setup.cfg'];

/**
 * Python files by the name they are imported by, the path from the topmost folder with an __init__.py around them, with the
 * folder that has to be on Python's path for it.
 */
function pythonNames(files) {
  const exact = new Set(files);
  const byName = new Map();
  const names = new Map();
  for (const file of files.filter(f => PYTHON.test(f))) {
    const stem = nameOf(file).replace(PYTHON, '');
    const parts = stem === '__init__' ? [] : [stem];
    let folder = folderOf(file);
    for (; folder && exact.has(folder + '/__init__.py'); folder = folderOf(folder)) parts.unshift(nameOf(folder));
    const name = parts.join('.');
    if (!name) continue;
    names.set(file, { name, folder });
    byName.set(name, [...(byName.get(name) ?? []), { file, folder }]);
  }
  const project = folder => !folder || PYTHON_PROJECT.some(name => exact.has(folder + '/' + name));
  /** The files a name can stand for in a file whose own modules are in the folder from. import json is no tools/json.py. */
  const find = (name, from) =>
    (byName.get(name) ?? [])
      .filter(
        ({ folder }) => folder === from || project(folder) || (nameOf(folder) === 'src' && project(folderOf(folder))),
      )
      .map(({ file }) => file);
  return { find, names };
}

/** The files a Python file's imports lead to. from package import name is the module of that name, or else the package. */
function pythonImports(text, file, { find, names }) {
  const found = [];
  const { name: own, folder } = names.get(file) ?? { name: '', folder: folderOf(file) };
  const inside = nameOf(file) === '__init__.py' ? own.split('.') : own.split('.').slice(0, -1);
  const { bare } = blankPython(text);
  const named = name => {
    const files = find(name, folder);
    return files.length ? files : null;
  };
  for (const [, dots, module, list] of bare.matchAll(
    /^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm,
  )) {
    if (dots.length > inside.length) continue;
    const base = [...(dots ? inside.slice(0, inside.length - dots.length + 1) : []), module].filter(Boolean).join('.');
    for (const item of list.replace(/[()\\]|#[^\n]*/g, ' ').split(',')) {
      const name = item.trim().split(/\s+/)[0];
      if (name) found.push(...(named(base + '.' + name) ?? named(base) ?? []));
    }
  }
  for (const [, list] of bare.matchAll(/^[ \t]*import[ \t]+([^\n#;]+)/gm))
    for (const item of list.split(',')) found.push(...find(item.trim().split(/\s+/)[0], folder));
  return found;
}

/**
 * For each test, the files it loads through the entry of a package: the entry and every module that one leads to. The entry is
 * what package.json names or the index beside it, or a top-level Python package's __init__.py; the test imports it, or a test
 * file it imports does. A module a test imports itself is no entry, and what that module loads is not counted.
 * @param {string} root
 * @param {string[]} files the project's files
 * @param {Iterable<string>} tests
 * @returns {Promise<{ loaded: Map<string, Set<string>>, packages: Package[] }>}
 */
export async function loadedThroughEntries(root, files, tests) {
  let bytes = MAX_READ_BYTES;
  let count = MAX_READ_FILES;
  const read = async path => {
    try {
      const { size } = await stat(join(root, path));
      if (size > Math.min(MAX_FILE_BYTES, bytes) || count <= 0) return '';
      bytes -= size;
      count--;
      return await readFile(join(root, path), 'utf8');
    } catch {
      return '';
    }
  };
  const packages = await readPackages(files, read);
  const resolve = resolver(files, packages);
  const python = pythonNames(files);
  const entries = new Set(
    packages.flatMap(({ main, entry, subpaths }) => [
      ...main,
      ...[entry, ...subpaths.values()].flatMap(files => [...files.import, ...files.require]),
    ]),
  );
  for (const [file, { name }] of python.names)
    if (nameOf(file) === '__init__.py' && !name.includes('.') && !TEST_FILE.test(file)) entries.add(file);
  const imported = new Map();
  const importsOf = async file => {
    if (!imported.has(file)) {
      const text = MODULE_SOURCE.test(file) || PYTHON.test(file) ? await read(file) : '';
      const found = PYTHON.test(file)
        ? pythonImports(text, file, python)
        : specifiersIn(text, file).flatMap(specifier => resolve(file, specifier));
      imported.set(
        file,
        [...new Set(found)].filter(target => target !== file),
      );
    }
    return imported.get(file);
  };
  const follow = async (start, into) => {
    const seen = new Set([start]);
    for (const file of seen) for (const target of await importsOf(file)) if (into(target)) seen.add(target);
    return seen;
  };
  const loaded = new Map();
  const result = new Map();
  for (const test of tests) {
    const reached = new Set();
    for (const file of await follow(test, target => TEST_FILE.test(target)))
      for (const entry of (await importsOf(file)).filter(target => entries.has(target))) {
        if (!loaded.has(entry)) loaded.set(entry, await follow(entry, target => !TEST_FILE.test(target)));
        for (const module of loaded.get(entry)) reached.add(module);
      }
    result.set(test, reached);
  }
  return { loaded: result, packages };
}
