import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readdir, realpath, readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveProgram } from '../platform/program.mjs';
import { behaviorHash } from './behavior.mjs';
import { isDependencyFile } from './dependency-files.mjs';
import { inspectValidationChain, scriptTokens } from './script-policy.mjs';
import { hasComputedModuleImports, linkWebAssets } from './web-dependencies.mjs';

const execute = promisify(execFile);
const IGNORED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'bower_components',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'dist',
  'dist-release',
  'coverage',
  'artifacts',
  '.revunio', // former product-name state directory; may still exist in user repositories
  '.vyrun', // former product-name state directory; may still exist in user repositories
  '.chalko',
  '.harness', // legacy state directory of the demo runner and MCP bridge (state now lives under .chalko)
  'playwright-report',
  'test-results',
  'secrets',
  '.secrets',
  'credentials',
  '.ssh',
  '.aws',
  '.gnupg',
]);
// These names also contain authored build tooling in some repositories.
// Only tracked files override their default generated-output exclusion.
const AMBIGUOUS_OUTPUT_DIRECTORIES = new Set(['build', 'out', 'target', 'obj']);
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
  '.ogg',
  '.wav',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.pyc',
  '.sqlite',
  '.db',
  '.wasm',
  '.map',
]);
// Agent credentials/configuration and nested generated sessions are outside source-review scope.
const PRIVATE_AGENT_CONFIG =
  /(?:^|\/)(?:\.codex\/(?:config\.toml|auth\.json)|\.claude\/settings(?:\.local)?\.json|\.gemini\/(?:settings|oauth_creds)\.json|\.claude\.json)$/i;
const PRIVATE_AGENT_DIRECTORY = /(?:^|\/)(?:\.claude\/(?:worktrees|projects)|\.codex\/(?:worktrees|sessions))$/i;
const MAX_FILES = 20000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_VISITED_ENTRIES = 100000;
// Large data files (catalogs, fixtures, exports) are not source to review: they are hashed into the revision so checks still go stale
// when they change, but kept out of review scopes. Manifests and compiler config stay reviewable at any size.
// Lockfiles count as data: hashing them keeps checks honest without spending review tokens on resolved dependency trees.
const DATA_EXTENSIONS = new Set([
  '.json',
  '.jsonl',
  '.ndjson',
  '.geojson',
  '.csv',
  '.tsv',
  '.xml',
  '.yaml',
  '.yml',
  '.txt',
  '.sql',
  '.lock',
]);
const LARGE_DATA_BYTES = 256 * 1024;
const MAX_DATA_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const REVIEWABLE_AT_ANY_SIZE = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|(?:chalko|vyrun)\.config\.json)$/i;
const isLargeData = (path, size) =>
  size > LARGE_DATA_BYTES && DATA_EXTENSIONS.has(extname(path).toLowerCase()) && !REVIEWABLE_AT_ANY_SIZE.test(path);
// Line-ending-normalized like fileReviewHashes, streamed: a CRLF pair split across chunks is joined by carrying a trailing CR.
const normalizedHashFile = path =>
  new Promise((done, fail) => {
    const h = createHash('sha256');
    let carry = '';
    createReadStream(path)
      .on('error', fail)
      .on('data', d => {
        let s = carry + d.toString('latin1');
        carry = s.endsWith('\r') ? '\r' : '';
        if (carry) s = s.slice(0, -1);
        h.update(s.replace(/\r\n/g, '\n'), 'latin1');
      })
      .on('end', () => {
        h.update(carry, 'latin1');
        done(h.digest('hex'));
      });
  });
const hashFile = path =>
  new Promise((done, fail) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('error', fail)
      .on('data', d => h.update(d))
      .on('end', () => done(h.digest('hex')));
  });
const SCRIPT_ROLES = ['typecheck', 'lint', 'test', 'build'];
const MODULE_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"\n]{1,300})['"]/g;

/**
 * Inventory files each JS/TS module imports. Relative specifiers resolve exactly (with or without an extension or /index);
 * other specifiers match by trailing path segments after an alias prefix such as "@/" or "~/", so "@/domain/lists" finds
 * src/domain/lists.ts. Direct local HTML/CSS assets add conservative two-way links.
 */
export function moduleImports(files, read) {
  const modules = files.filter(f => MODULE_SOURCE.test(f)),
    byKey = new Map(),
    byName = new Map();
  const add = (key, file) => {
    byKey.set(key, [...(byKey.get(key) ?? []), file]);
    const name = key.split('/').pop();
    byName.set(name, [...new Set([...(byName.get(name) ?? []), key])]);
  };
  for (const file of modules) {
    add(file.replace(/\.[^./]+$/, ''), file);
    if (/\/index\.[^./]+$/.test(file)) add(file.replace(/\/index\.[^./]+$/, ''), file);
  }
  const exact = new Set(files),
    result = {};
  const normalize = path => {
    const out = [];
    for (const part of path.split('/')) {
      if (part === '..') {
        if (!out.length) return null;
        out.pop();
      } else if (part && part !== '.') out.push(part);
    }
    return out.join('/');
  };
  for (const file of modules) {
    const found = new Set();
    for (const [, spec] of read(file).matchAll(SPECIFIER)) {
      if (spec.startsWith('.')) {
        const path = normalize(file.split('/').slice(0, -1).concat(spec).join('/'));
        if (path === null) continue;
        if (exact.has(path)) found.add(path);
        else for (const target of byKey.get(path) ?? byKey.get(path.replace(/\.[^./]+$/, '')) ?? []) found.add(target);
        continue;
      }
      const rest = spec.replace(/^[@~#]\//, '').replace(/\/$/, '');
      if (!rest) continue;
      for (const key of byName.get(rest.split('/').pop()) ?? [])
        if (key === rest || key.endsWith('/' + rest)) for (const target of byKey.get(key)) found.add(target);
    }
    found.delete(file);
    if (found.size) result[file] = [...found].sort();
  }
  return linkWebAssets(result, files, read);
}
const portable = path => path.split(sep).join('/');
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

function excludeFile(path) {
  const name = basename(path).toLowerCase();
  const sourceCode = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|php|rb|sh|ps1)$/.test(name);
  return (
    name.startsWith('.env') ||
    (!sourceCode && /^(?:\.?secrets?|\.?credentials)(?:[.-]|$)/i.test(name)) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i.test(name) ||
    /^service[-_]account.*\.json$/i.test(name) ||
    (!sourceCode && /(?:private[-_]?key|key[-_]?private)/i.test(name)) ||
    ['.pem', '.key', '.p12', '.pfx', '.log', '.tsbuildinfo'].includes(extname(name)) ||
    name === '.npmrc' ||
    name === '.netrc' ||
    name === '.pypirc' ||
    name === '.ds_store' ||
    PRIVATE_AGENT_CONFIG.test(path) ||
    BINARY_EXTENSIONS.has(extname(name))
  );
}

async function gitInventory(root) {
  try {
    const git = await resolveProgram('git', { cwd: root });
    // Git discovery must not execute repository-configured filesystem helpers.
    const prefix = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root];
    const { stdout } = await execute(
      git,
      [...prefix, 'ls-files', '-t', '--cached', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15000, windowsHide: true },
    );
    let head = null;
    try {
      head = (
        await execute(git, [...prefix, 'rev-parse', '--verify', 'HEAD'], {
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
        })
      ).stdout.trim();
    } catch {
      /* An uncommitted repository has no HEAD yet. */
    }
    const paths = new Set(),
      tracked = new Set();
    for (const record of stdout.split('\0').filter(Boolean)) {
      if (!/^[HSM?] /.test(record)) throw Error('Unexpected Git inventory status');
      const path = record.slice(2).replaceAll('\\', '/');
      paths.add(path);
      if (record[0] !== '?') tracked.add(path);
    }
    return { paths, tracked, head };
  } catch (error) {
    if (error.code === 'ENOENT' || (error.code === 128 && /not a git repository/i.test(error.stderr ?? '')))
      return { paths: null, tracked: new Set(), head: null };
    throw new Error(`Cannot determine the repository's Git inventory: ${error.message}`, { cause: error });
  }
}

const SCRIPT_ROLE_NAMES = {
  typecheck: ['typecheck', 'type-check', 'check:types'],
  lint: ['lint'],
  test: ['test'],
  build: ['build'],
};
const SCRIPT_TO_ROLE = new Map(
  Object.entries(SCRIPT_ROLE_NAMES).flatMap(([role, list]) => list.map(name => [name, role])),
);
const PYTHON_CONFIG_FILE = /(?:^|\/)(?:pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini)$/;
const PYTHON_TEST_FILE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const normCwd = value => {
  const normalized = resolve(value).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

function packageChecks(path, manifest, root) {
  const folder = dirname(path) === '.' ? '' : portable(dirname(path));
  const scripts = manifest.scripts ?? {};
  return SCRIPT_ROLES.flatMap(role => {
    const script = SCRIPT_ROLE_NAMES[role].find(name => typeof scripts[name] === 'string' && scripts[name].trim());
    if (!script) return [];
    const text = scripts[script];
    const chain = inspectValidationChain(scripts, script),
      reason = chain.blockedReason;
    const workspaceDelegates = reason
      ? []
      : chain.scripts.filter(name =>
          scriptTokens(scripts[name]).some(word => ['turbo', 'nx'].includes(programBase(word))),
        );
    const directWorkspaceScript =
      !folder &&
      workspaceDelegates.length === 1 &&
      workspaceDelegates[0] === script &&
      programBase(singleScriptTokens(text)?.[0]) === 'turbo';
    const blocker =
      reason ??
      (workspaceDelegates.length && !directWorkspaceScript
        ? 'Workspace task delegated through another command; configure the exact reviewed argv.'
        : null);
    return [
      {
        id: folder ? `${folder}:${role}` : role,
        command: ['npm', '--ignore-scripts', 'run', script],
        cwd: resolve(root, folder),
        required: true,
        packageDir: folder,
        scope: folder || '(root)',
        ecosystem: 'node',
        role,
        source: 'discovered',
        script: text,
        scriptReferences: chain.scripts,
        ...(directWorkspaceScript ? { workspaceScript: true } : {}),
        ...(blocker ? { blockedReason: blocker } : {}),
      },
    ];
  });
}

function workspaceGlobToRegex(pattern) {
  let out = '',
    i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (pattern.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (pattern[i] === '*') {
      out += '[^/]*';
      i++;
    } else if (pattern[i] === '?') {
      out += '[^/]';
      i++;
    } else out += pattern[i++].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$');
}

function matchWorkspaceGlobs(dirs, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return [];
  const includes = [],
    excludes = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string') return null;
    let text = raw.trim();
    if (!text || text.length > 200 || /[\x00-\x1f\x7f\\\[\]{}()]/.test(text)) return null;
    const neg = text.startsWith('!');
    if (neg) text = text.slice(1).trim();
    text = text.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!text || text.startsWith('/') || text.split('/').includes('..') || /^[A-Za-z]:/.test(text)) return null;
    const re = workspaceGlobToRegex(text);
    (neg ? excludes : includes).push(re);
  }
  if (!includes.length) return [];
  return dirs.filter(dir => includes.some(r => r.test(dir)) && !excludes.some(r => r.test(dir))).sort();
}

function parsePnpmWorkspacePatterns(text) {
  const patterns = [];
  let inPackages = false,
    seenPackages = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(rawLine) && !/^-\s/.test(rawLine)) {
      inPackages = /^packages\s*:/.test(trimmed);
      if (inPackages) {
        if (seenPackages || !/^packages\s*:\s*(?:#.*)?$/.test(trimmed)) return [];
        seenPackages = true;
      }
      continue;
    }
    if (!inPackages) continue;
    const value = /^-\s+(?:"([^"\\]+)"|'([^']+)'|([\w./*-][\w./*?-]*))(?:\s+#.*)?$/.exec(trimmed);
    if (!value) return [];
    patterns.push(value[1] ?? value[2] ?? value[3]);
  }
  return patterns;
}

function discoverNodeWorkspaces(rootManifest, pnpmWorkspaceText, packageDirs) {
  const candidates = packageDirs.filter(Boolean);
  const declared = rootManifest?.workspaces;
  const nodePatterns = Array.isArray(declared) ? declared : declared?.packages;
  const packageMembers = matchWorkspaceGlobs(candidates, nodePatterns) ?? [];
  const pnpmMembers =
    pnpmWorkspaceText === null
      ? []
      : (matchWorkspaceGlobs(candidates, parsePnpmWorkspacePatterns(pnpmWorkspaceText)) ?? []);
  const nodeMembersByManager = { npm: packageMembers, yarn: packageMembers, pnpm: pnpmMembers };
  const declaredManager =
    typeof rootManifest?.packageManager === 'string' && /^(npm|yarn|pnpm)@/.exec(rootManifest.packageManager)?.[1];
  const turboManager = declaredManager || (pnpmWorkspaceText === null ? 'npm' : !declared ? 'pnpm' : null);
  return { nodeMembersByManager, turboManager };
}

function stripTomlComments(text) {
  return String(text)
    .split(/\r?\n/)
    .map(line => {
      let quote = null,
        out = '';
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
          out += ch;
          if (quote === '"' && ch === '\\' && i + 1 < line.length) out += line[++i];
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
          out += ch;
        } else if (ch === '#') {
          break;
        } else {
          out += ch;
        }
      }
      return out;
    })
    .join('\n');
}

function extractTomlStringArray(sectionText, key) {
  const name = '(?:' + key + '|"' + key + '"|\'' + key + "')";
  const re = new RegExp('(?:^|\\n)[ \\t]*' + name + '[ \\t]*=[ \\t]*\\[', 'm');
  const match = re.exec(sectionText);
  if (!match) return null;
  let i = match.index + match[0].length,
    quote = null,
    cur = '',
    items = [];
  while (i < sectionText.length) {
    const ch = sectionText[i++];
    if (quote) {
      if (quote === '"' && ch === '\\' && i < sectionText.length) cur += sectionText[i++];
      else if (ch === quote) {
        items.push(cur);
        cur = '';
        quote = null;
      } else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur = '';
      continue;
    }
    if (ch === ']') return items;
    if (/[\s,]/.test(ch)) continue;
    return null;
  }
  return null;
}

function parseCargoWorkspace(text) {
  const cleaned = stripTomlComments(text);
  const lines = cleaned.split('\n');
  let inWorkspace = false;
  const body = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inWorkspace = /^\[\s*(?:workspace|"workspace"|'workspace')\s*\]$/.test(trimmed);
      continue;
    }
    if (inWorkspace) body.push(line);
  }
  if (!body.length && !/^\s*\[\s*(?:workspace|"workspace"|'workspace')\s*\]\s*$/m.test(cleaned)) return null;
  const section = body.join('\n');
  const members = extractTomlStringArray(section, 'members');
  const exclude = extractTomlStringArray(section, 'exclude') ?? [];
  const defaultMembers = extractTomlStringArray(section, 'default-members');
  return { isWorkspace: true, members, exclude, defaultMembers };
}

export function cargoTestPackages(tomlText, childRelDirs, { all = false } = {}) {
  const hasPackage = /^\s*\[\s*(?:package|"package"|'package')\s*\]/m.test(stripTomlComments(tomlText));
  const ws = parseCargoWorkspace(tomlText);
  const root = hasPackage ? ['.'] : [];
  if (!ws) return root;
  if (!all && ws.defaultMembers === null && hasPackage) return root;
  const members = matchWorkspaceGlobs(childRelDirs, ws.members);
  const excludes = matchWorkspaceGlobs(childRelDirs, ws.exclude);
  if (!members || !excludes) return null;
  const selected = [...root, ...members.filter(member => !excludes.includes(member))];
  return !all && ws.defaultMembers !== null ? matchWorkspaceGlobs(selected, ws.defaultMembers) : selected;
}

function owningDirectory(file, dirSet) {
  let current = dirname(file) === '.' ? '' : portable(dirname(file));
  for (;;) {
    if (dirSet.has(current)) return current;
    if (!current) return null;
    const parent = dirname(current);
    current = parent === '.' ? '' : portable(parent);
  }
}

function nonNodeChecks(files, contents, root) {
  const checks = [];
  const pythonDirs = new Set(),
    goDirs = new Set(),
    cargoDirs = new Set();
  for (const file of files) {
    const dir = dirname(file) === '.' ? '' : portable(dirname(file));
    if (PYTHON_CONFIG_FILE.test(file)) pythonDirs.add(dir);
    if (basename(file) === 'go.mod') goDirs.add(dir);
    if (basename(file) === 'Cargo.toml') cargoDirs.add(dir);
  }

  // Python (pytest): emit per Python project directory that owns at least one Python test file.
  const pythonWithTests = new Set();
  for (const file of files) {
    if (!PYTHON_TEST_FILE.test(file)) continue;
    const owner = owningDirectory(file, pythonDirs);
    if (owner !== null) pythonWithTests.add(owner);
  }
  for (const dir of [...pythonWithTests].sort((a, b) => a.localeCompare(b, 'en'))) {
    checks.push({
      id: dir ? `${dir}:pytest` : 'pytest',
      command: ['python', '-m', 'pytest'],
      cwd: resolve(root, dir),
      required: true,
      packageDir: dir,
      scope: dir || '(root)',
      ecosystem: 'python',
      role: 'test',
      source: 'discovered',
    });
  }

  // Go (go test ./...): each go.mod module owns _test.go files within its module boundary, excluding dot/underscore/testdata/vendor dirs.
  const goWithTests = new Set();
  for (const file of files) {
    if (!file.endsWith('_test.go')) continue;
    const owner = owningDirectory(file, goDirs);
    if (owner === null) continue;
    const rel = owner ? file.slice(owner.length + 1) : file;
    const segments = rel.split('/').slice(0, -1);
    if (segments.every(seg => !/^[._]/.test(seg) && seg !== 'testdata' && seg !== 'vendor')) goWithTests.add(owner);
  }
  for (const dir of [...goWithTests].sort((a, b) => a.localeCompare(b, 'en'))) {
    checks.push({
      id: dir ? `${dir}:go-test` : 'go-test',
      command: ['go', 'test', './...'],
      cwd: resolve(root, dir),
      required: true,
      packageDir: dir,
      scope: dir || '(root)',
      ecosystem: 'go',
      role: 'test',
      source: 'discovered',
    });
  }

  // Rust (cargo test --offline): per Cargo.toml crate or [workspace] root with owned or member .rs sources.
  const rustWithSources = new Set();
  for (const file of files) {
    if (!file.endsWith('.rs')) continue;
    const owner = owningDirectory(file, cargoDirs);
    if (owner !== null) rustWithSources.add(owner);
  }
  const sortedCargoDirs = [...cargoDirs].sort((a, b) => a.localeCompare(b, 'en'));
  const cargoWorkspaces = {};
  for (const wsDir of sortedCargoDirs) {
    const manifestPath = wsDir ? `${wsDir}/Cargo.toml` : 'Cargo.toml';
    const raw = contents.get(manifestPath)?.toString('utf8');
    if (!raw) continue;
    const prefix = wsDir ? `${wsDir}/` : '';
    const childRelDirs = sortedCargoDirs
      .filter(d => d !== wsDir && (!prefix || d.startsWith(prefix)))
      .map(d => (prefix ? d.slice(prefix.length) : d));
    const activeRels = cargoTestPackages(raw, childRelDirs);
    if (!activeRels) continue;
    const covered = activeRels
      .filter(r => r !== '.')
      .map(r => prefix + r)
      .sort();
    if (covered.length) cargoWorkspaces[wsDir] = covered;
  }
  for (const dir of sortedCargoDirs) {
    const covered = cargoWorkspaces[dir] ?? [];
    if (!rustWithSources.has(dir) && !covered.some(m => rustWithSources.has(m))) continue;
    checks.push({
      id: dir ? `${dir}:cargo-test` : 'cargo-test',
      command: ['cargo', 'test', '--offline'],
      cwd: resolve(root, dir),
      required: true,
      packageDir: dir,
      scope: dir || '(root)',
      ecosystem: 'rust',
      role: 'test',
      source: 'discovered',
    });
  }

  return { checks, cargoWorkspaces };
}

function programBase(word) {
  return String(word ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(?:cmd|exe|bat|ps1)$/, '');
}

function singleScriptTokens(script) {
  if (typeof script !== 'string' || !script.trim() || /[;&|<>$\x60%]|\r|\n/.test(script)) return null;
  try {
    const words = scriptTokens(script);
    return words.length ? words : null;
  } catch {
    return null;
  }
}

function isUnfilteredCargoTest(command) {
  if (!Array.isArray(command) || command.length < 2) return false;
  if (programBase(command[0]) !== 'cargo' || command[1] !== 'test') return false;
  const SAFE_FLAGS = new Set([
    '--offline',
    '--locked',
    '--frozen',
    '--workspace',
    '--all',
    '--all-targets',
    '--all-features',
    '--no-default-features',
    '--release',
    '--verbose',
    '-v',
    '-vv',
    '--quiet',
    '-q',
    '--no-fail-fast',
  ]);
  for (let i = 2; i < command.length; i++) {
    const a = command[i];
    if (SAFE_FLAGS.has(a)) continue;
    if (/^(?:--color|--jobs)(?:=|$)|^-j$/.test(a)) {
      if (!a.includes('=')) i++;
      continue;
    }
    return false;
  }
  return true;
}

function workspaceTasks(words, workspaces) {
  if (!Array.isArray(words) || !words.length) return [];
  const wrappers = ['npx', 'env'];
  let offset = 0;
  while (wrappers.includes(programBase(words[offset]))) offset++;
  const tool = programBase(words[offset]),
    args = words.slice(offset + 1);
  const workspaceFlag = {
    npm: /^(?:--workspaces(?:=true)?|-ws)$/,
    pnpm: /^(?:--recursive|-r)$/,
  }[tool];
  let tasks,
    manager = tool;
  if (workspaceFlag instanceof RegExp) {
    if (!args.some(arg => workspaceFlag.test(arg))) return [];
    const positional = args.filter(arg => !workspaceFlag.test(arg) && !(tool === 'npm' && arg === '--ignore-scripts'));
    if (positional.length === 2 && ['run', ...(tool === 'npm' ? ['run-script'] : [])].includes(positional[0]))
      tasks = positional.slice(1);
    else if (positional.length === 1) tasks = positional[0] === 't' && tool === 'npm' ? ['test'] : positional;
  } else if (tool === 'yarn' && args[0] === 'workspaces' && args[1] === 'foreach') {
    const options = args.slice(2, -2);
    if (
      args.at(-2) === 'run' &&
      options.some(arg => arg === '-A' || arg === '--all') &&
      options.every(arg => ['-A', '--all', '-p', '--parallel', '-v', '--verbose'].includes(arg))
    )
      tasks = args.slice(-1);
  } else if (tool === 'turbo' && args[0] === 'run') {
    // Flagged commands can preview or restrict tasks. Keep per-package checks when the command is ambiguous.
    tasks = args.slice(1);
    manager = workspaces.turboManager;
  }
  if (!tasks?.length || !tasks.every(task => SCRIPT_TO_ROLE.has(task))) return [];
  return (workspaces.nodeMembersByManager?.[manager] ?? []).flatMap(dir => tasks.map(task => [dir, task]));
}

function rootWorkspaceTasks(check, workspaces) {
  if (check.required === false || check.blockedReason || (check.packageDir ?? '') !== '') return [];
  return [
    ...workspaceTasks(check.command, workspaces),
    ...(check.source === 'discovered' ? workspaceTasks(singleScriptTokens(check.script), workspaces) : []),
  ];
}

/** Deduplicate redundant exact-(cwd, command), package-wrapped, and workspace-covered checks deterministically without losing coverage. */
export function deduplicateChecks(checks, workspaces = {}, criterionChecks = new Set(), discovered = checks) {
  const items = checks.map((c, index) => ({
    check: { ...c, ...(c.dedupedFrom ? { dedupedFrom: undefined } : {}) },
    index,
    dropped: false,
    dedupedFrom: [],
  }));
  const deduplicatedChecks = [];
  const isIndependent = check => check.source === 'config' || criterionChecks.has(check.id);
  const absorb = (keeper, victim, reason) => {
    victim.dropped = true;
    const record = {
      id: victim.check.id,
      keptId: keeper.check.id,
      packageDir: victim.check.packageDir ?? '',
      cwd: victim.check.cwd,
      command: [...(victim.check.command ?? [])],
      ...(victim.check.script ? { script: victim.check.script } : {}),
      ...(victim.check.scriptReferences ? { scriptReferences: [...victim.check.scriptReferences] } : {}),
      ...(victim.check.ecosystem ? { ecosystem: victim.check.ecosystem } : {}),
      ...(victim.check.role ? { role: victim.check.role } : {}),
      ...(victim.check.source ? { source: victim.check.source } : {}),
      reason,
    };
    for (const descendant of victim.dedupedFrom) descendant.keptId = keeper.check.id;
    keeper.dedupedFrom.push(record, ...victim.dedupedFrom);
    deduplicatedChecks.push(record);
  };

  // Pass 1: exact normalized (cwd, command) duplicates. Configured > unblocked > required > earlier.
  const exactGroups = new Map();
  for (const item of items) {
    if (!item.check.cwd || !Array.isArray(item.check.command) || !item.check.command.length) continue;
    const key = normCwd(item.check.cwd) + '\0' + JSON.stringify(item.check.command);
    const group = exactGroups.get(key) ?? [];
    group.push(item);
    exactGroups.set(key, group);
  }
  const rank = item => [
    item.check.source === 'config' ? 0 : 1,
    item.check.blockedReason ? 1 : 0,
    item.check.required === false ? 1 : 0,
    item.index,
  ];
  const cmpRank = (a, b) => {
    const ra = rank(a),
      rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  };
  for (const group of exactGroups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(cmpRank);
    const keeper = sorted[0];
    for (const victim of sorted.slice(1)) {
      if (isIndependent(victim.check)) continue;
      if (keeper.check.required === false && victim.check.required !== false) continue;
      if (keeper.check.blockedReason && !victim.check.blockedReason) continue;
      absorb(keeper, victim, 'duplicate_command');
    }
  }

  // Pass 2: runnable package.json check whose single script runs the exact same non-Node command in the same cwd.
  const active = () => items.filter(i => !i.dropped);
  for (const pkg of active()) {
    if (pkg.check.ecosystem !== 'node' || pkg.check.blockedReason || pkg.check.required === false) continue;
    const scriptWords = singleScriptTokens(pkg.check.script);
    if (!scriptWords) continue;
    const pkgCwd = normCwd(pkg.check.cwd);
    const scriptJson = JSON.stringify(scriptWords);
    for (const other of active()) {
      if (
        other === pkg ||
        isIndependent(other.check) ||
        other.check.source !== 'discovered' ||
        other.check.ecosystem === 'node'
      )
        continue;
      if (normCwd(other.check.cwd) === pkgCwd && JSON.stringify(other.check.command) === scriptJson) {
        absorb(pkg, other, 'wrapped_by_package_script');
      }
    }
  }

  // Pass 3: a workspace runner covers its own member's selected script.
  const memberKey = check => check.packageDir + '\0' + check.command.at(-1);
  const isNodeMember = check => check.source === 'discovered' && check.ecosystem === 'node' && check.packageDir;
  const nodeMembers = new Map(
    active()
      .filter(item => isNodeMember(item.check))
      .map(item => [memberKey(item.check), item]),
  );
  const blockedMembers = new Map(
    discovered.filter(check => isNodeMember(check) && check.blockedReason).map(check => [memberKey(check), check]),
  );
  const workspaceKeepers = new Map();
  for (const item of active()) {
    const keys = rootWorkspaceTasks(item.check, workspaces).map(([dir, task]) => dir + '\0' + task);
    if (item.check.source === 'discovered' && item.check.workspaceScript && !keys.length) {
      item.check.blockedReason = 'Workspace task scope is unknown; configure the exact reviewed argv.';
      continue;
    }
    const blocked = keys.map(key => blockedMembers.get(key)).find(Boolean);
    if (blocked && item.check.source === 'discovered') {
      item.check.blockedReason = 'Workspace member ' + blocked.id + ' requires review: ' + blocked.blockedReason;
      continue;
    }
    for (const key of keys) {
      if (!workspaceKeepers.has(key)) workspaceKeepers.set(key, item);
    }
  }
  for (const [key, child] of nodeMembers) {
    if (child.check.blockedReason || criterionChecks.has(child.check.id)) continue;
    const keeper = workspaceKeepers.get(key);
    if (keeper) absorb(keeper, child, 'covered_by_workspace_root');
  }

  // Pass 4: Cargo workspace root check covering discovered Cargo workspace member crates.
  const cargoWorkspaces = workspaces.cargoWorkspaces ?? {};
  for (const [wsDir, members] of Object.entries(cargoWorkspaces)) {
    const memberSet = new Set(members);
    const keeper = active().find(
      i =>
        (i.check.packageDir ?? '') === wsDir &&
        i.check.required !== false &&
        !i.check.blockedReason &&
        isUnfilteredCargoTest(i.check.command),
    );
    if (!keeper) continue;
    for (const child of active()) {
      if (
        child === keeper ||
        isIndependent(child.check) ||
        child.check.source !== 'discovered' ||
        child.check.ecosystem !== 'rust'
      )
        continue;
      if (memberSet.has(child.check.packageDir)) absorb(keeper, child, 'covered_by_cargo_workspace');
    }
  }

  const kept = active().map(item => {
    const out = { ...item.check };
    delete out.dedupedFrom;
    if (item.dedupedFrom.length) out.dedupedFrom = item.dedupedFrom;
    return out;
  });
  return { checks: kept, deduplicatedChecks };
}

/** Read-only classification of checks affected vs unaffected by a list of changed paths (never skips unverified checks in the gate). */
export function checksForChangedPaths(checks = [], changedPaths = []) {
  const paths = [...changedPaths].map(p => String(p).replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean);
  if (!paths.length) return { affected: [], unaffected: [...checks] };
  const hasRootChange = paths.some(p => !p.includes('/'));
  const affected = [],
    unaffected = [];
  for (const check of checks) {
    const dir = check?.packageDir ?? '';
    const hit = !dir || hasRootChange || paths.some(p => p === dir || p.startsWith(dir + '/'));
    (hit ? affected : unaffected).push(check);
  }
  return { affected, unaffected };
}

function summarize(
  root,
  revision,
  files,
  stack,
  areas,
  checks,
  packageSummaries,
  gitIgnoreApplied,
  excludedDirectories,
  excludedDirectoryCount,
  excludedData = [],
) {
  const listed = files.slice(0, 120);
  return [
    'Repository inventory (discovery only; source review is still required)',
    `Root: ${root}`,
    `Revision: ${revision}`,
    `Stack: ${stack.join(', ') || 'Unclassified; inspect architecture manually'}`,
    `Text files: ${files.length}; Git ignore applied: ${gitIgnoreApplied}`,
    `Excluded directories (not reviewed): ${excludedDirectoryCount}; examples: ${
      excludedDirectories
        .slice(0, 12)
        .map(e => e.path + ' [' + e.reason + ']')
        .join(', ') || '(none)'
    }`,
    ...(excludedData.length
      ? [
          `Large data files over ${LARGE_DATA_BYTES / 1024} KiB (hashed into the revision, not source-reviewed): ${excludedData.length}; examples: ${excludedData
            .slice(0, 12)
            .map(d => d.path)
            .join(', ')}`,
        ]
      : []),
    `Areas: ${areas.map(area => `${area.id} (${area.files})`).join(', ')}`,
    `Validation checks: ${checks.map(check => `${check.id}: ${check.command.join(' ')}${check.blockedReason ? ' [requires review]' : ''}`).join('; ') || 'None discovered; establish explicit quality criteria'}`,
    ...packageSummaries.map(summary => `Manifest: ${summary}`),
    'Source paths:',
    ...listed,
    ...(files.length > listed.length
      ? [`... ${files.length - listed.length} additional paths available in the inventory`]
      : []),
    'No test, code review, security, UI or architecture result is implied by this inventory.',
  ]
    .join('\n')
    .slice(0, 20000);
}

/** Discover source, architecture clues and candidate validation commands without executing project code. */
/** Root .gitignore for folders that are not Git repositories: a conservative subset (no negations, no nested files). Returns null when it cannot be applied safely. */
export function rootIgnoreRules(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map(l => l.replace(/\s+$/, ''))
    .filter(l => l && !l.startsWith('#'));
  if (lines.some(l => l.startsWith('!') || l.includes('\\'))) return null;
  const rules = lines
    .map(raw => {
      const dirOnly = raw.endsWith('/'),
        body = raw.replace(/^\/+/, '').replace(/\/+$/, ''),
        anchored = raw.startsWith('/') || body.includes('/');
      if (!body || /^\*+$/.test(body)) return null;
      const glob = body
        .split(/(\*\*|\*|\?)/)
        .map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.replace(/[.+^${}()|[\]]/g, '\\$&')))
        .join('');
      return { dirOnly, re: new RegExp(anchored ? '^' + glob + '$' : '(?:^|/)' + glob + '$', 'i') };
    })
    .filter(Boolean);
  return { test: (path, isDirectory) => rules.some(r => (!r.dirOnly || isDirectory) && r.re.test(path)) };
}
/** Skill folders that skills-lock.json records as installed from an upstream repository: third-party agent tooling, like node_modules. */
async function vendoredSkillDirectories(root) {
  let lock;
  try {
    lock = JSON.parse(await readFile(join(root, 'skills-lock.json'), 'utf8'));
  } catch {
    return new Set();
  }
  const entries = Array.isArray(lock?.skills) ? lock.skills : Object.values(lock?.skills ?? {});
  return new Set(
    entries
      .filter(
        e =>
          typeof e?.repository === 'string' && /^https:\/\//.test(e.repository) && typeof e.installed_path === 'string',
      )
      .map(e => portable(e.installed_path).replace(/^\.\//, '').replace(/\/+$/, ''))
      .filter(p => p && !p.startsWith('/') && !p.split('/').includes('..') && !/^[A-Za-z]:/.test(p)),
  );
}
/** Lines in a file as an editor numbers them: a final line without a newline counts, an empty file has none. */
export function lineCount(bytes) {
  let n = 0;
  for (const b of bytes) if (b === 10) n++;
  return bytes.length && bytes[bytes.length - 1] !== 10 ? n + 1 : n;
}
// Web frontend detection. E-mail template folders never count; everything else errs toward counting (a missed UI is worse).
const WEB_EMAIL_DIR = /(?:^|\/)(?:mail|mails|mailers?|emails?|email[-_]templates?|mail[-_]templates?)\//i;
const WEB_SERVER_TEMPLATE =
  /\.(?:cshtml|razor|erb|blade\.php|ejs|hbs|handlebars|pug|jade|jinja2?|j2|njk|twig|liquid|mustache|haml|jsp|ftl|gohtml|tmpl|heex|[hl]?eex|tera)$/i;
const WEB_CONFIG =
  /(?:^|\/)(?:(?:vite|next|nuxt|svelte|astro|webpack|tailwind|postcss|quasar|remix|eleventy)\.config\.[^/]+|angular\.json|gatsby-config\.[cm]?[jt]s|ember-cli-build\.[cm]?js|\.eleventy\.[cm]?js|\.vitepress\/config\.[^/]+|electron-builder\.(?:json|ya?ml)|forge\.config\.[cm]?js|stencil\.config\.ts)$/;
// Manifests (and Go sources, whose standard library serves web pages with no manifest entry) that can name a server-side web
// framework, and the names that make plain templates/ HTML a rendered page.
const WEB_FRAMEWORK_MANIFEST =
  /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.(?:py|cfg)|Gemfile|composer\.json|[^/]+\.(?:cs|fs|vb)proj|go\.mod|[^/]+\.go|Cargo\.toml|mix\.exs|pom\.xml|build\.gradle(?:\.kts)?)$/;
const WEB_FRAMEWORK_TEXT =
  /\b(?:django|flask|fastapi|starlette|jinja2|quart|pyramid|bottle|tornado|sanic|rails|sinatra|hanami|laravel|symfony|twig\/twig|express|koa|fastify|@hapi\/hapi|@nestjs\/core|ejs|pug|nunjucks|handlebars|Microsoft\.NET\.Sdk\.Web|Microsoft\.AspNetCore|gin-gonic|labstack\/echo|gofiber|html\/template|net\/http|axum|actix-web|rocket|warp|askama|tera|leptos|poem|salvo|phoenix|ktor|spring-boot-starter-(?:web|thymeleaf)|thymeleaf)\b/i;
const WEB_FRONTEND_DEPENDENCIES = [
  'next',
  'react',
  'react-dom',
  'vue',
  'svelte',
  '@sveltejs/kit',
  'nuxt',
  'astro',
  'solid-js',
  'preact',
  '@angular/core',
  '@builder.io/qwik',
  'expo',
  'expo-router',
  'vite',
  'webpack',
  'parcel',
  'remix',
  '@remix-run/react',
  'gatsby',
  'lit',
  'alpinejs',
  'tailwindcss',
  'ember-source',
  '@hotwired/stimulus',
  '@hotwired/turbo',
  'htmx.org',
  'electron',
  '@stencil/core',
  '@11ty/eleventy',
  'vitepress',
  'vuepress',
  'quasar',
  'jquery',
  'bootstrap',
  '@docusaurus/core',
];
export async function inspectRepository(selectedRoot, { deduplicate = true } = {}) {
  if (typeof selectedRoot !== 'string' || !selectedRoot.trim())
    throw new TypeError('A repository directory is required.');
  const root = await realpath(resolve(selectedRoot));
  if (!(await lstat(root)).isDirectory()) throw new Error('Repository root must be a directory.');
  const git = await gitInventory(root);
  const vendored = await vendoredSkillDirectories(root);
  let ignoreRules = null;
  if (!git.paths) {
    try {
      ignoreRules = rootIgnoreRules(await readFile(join(root, '.gitignore'), 'utf8'));
    } catch {
      ignoreRules = null;
    }
  }
  const gitDirectories = new Set();
  for (const path of git.paths ?? []) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) gitDirectories.add(parts.slice(0, index).join('/'));
  }
  const trackedDirectories = new Set();
  for (const path of git.tracked) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) trackedDirectories.add(parts.slice(0, i).join('/'));
  }
  const files = [];
  const contents = new Map();
  let ignoredCount = 0,
    excludedDirectoryCount = 0;
  const excludedDirectories = [];
  const excludeDirectory = (path, reason) => {
    ignoredCount++;
    excludedDirectoryCount++;
    if (excludedDirectories.length < 200) excludedDirectories.push({ path, reason });
  };
  let totalBytes = 0,
    dataBytes = 0;
  const excludedData = [];
  let visited = 0;
  async function walk(folder, trackedOnly = false) {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (++visited > MAX_VISITED_ENTRIES)
        throw new Error('Repository inventory exceeds the safe entry budget; narrow the selected root.');
      const absolute = join(folder, entry.name);
      const path = portable(relative(root, absolute));
      if (entry.isSymbolicLink()) {
        ignoredCount++;
        continue;
      }
      if (entry.isDirectory()) {
        if (PRIVATE_AGENT_DIRECTORY.test(path)) {
          excludeDirectory(path, 'private_agent_history_or_generated_worktree');
          continue;
        }
        if (IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) {
          excludeDirectory(path, 'dependency_private_or_generated');
          continue;
        }
        if (git.paths && !gitDirectories.has(path)) {
          excludeDirectory(path, 'not_in_git_file_inventory');
          continue;
        }
        if (vendored.has(path)) {
          excludeDirectory(path, 'vendored_skill_from_skills_lock');
          continue;
        }
        if (ignoreRules?.test(path, true)) {
          excludeDirectory(path, 'root_gitignore_without_git');
          continue;
        }
        const generated = AMBIGUOUS_OUTPUT_DIRECTORIES.has(entry.name.toLowerCase());
        if ((generated || trackedOnly) && !trackedDirectories.has(path)) {
          excludeDirectory(path, 'untracked_generated_output');
          continue;
        }
        if (!inside(root, await realpath(absolute))) {
          ignoredCount++;
          continue;
        }
        await walk(absolute, trackedOnly || generated);
        continue;
      }
      if (
        !entry.isFile() ||
        excludeFile(path) ||
        (git.paths && !git.paths.has(path)) ||
        (trackedOnly && !git.tracked.has(path)) ||
        ignoreRules?.test(path, false)
      ) {
        ignoredCount++;
        continue;
      }
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink() || !inside(root, await realpath(absolute))) {
        ignoredCount++;
        continue;
      }
      if (isLargeData(path, stat.size) || /(?:^|\/)bun\.lockb$/i.test(path)) {
        dataBytes += stat.size;
        if (dataBytes > MAX_DATA_TOTAL_BYTES)
          throw new Error('Large data files exceed the safe hashing budget; narrow the selected root.');
        excludedData.push({
          path,
          bytes: stat.size,
          hash: await hashFile(absolute),
          ...(isDependencyFile(path) ? { reviewHash: await normalizedHashFile(absolute) } : {}),
        });
        if (!inside(root, await realpath(absolute)))
          throw new Error(`Source path changed outside the selected root: ${path}`);
        continue;
      }
      if (stat.size > MAX_FILE_BYTES)
        throw new Error(`Source file exceeds the ${MAX_FILE_BYTES}-byte inventory limit: ${path}`);
      const content = await readFile(absolute);
      if (!inside(root, await realpath(absolute)))
        throw new Error(`Source path changed outside the selected root: ${path}`);
      if (content.includes(0)) {
        ignoredCount++;
        continue;
      }
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(content);
      } catch {
        ignoredCount++;
        continue;
      }
      if (files.length >= MAX_FILES || totalBytes + content.length > MAX_TOTAL_BYTES)
        throw new Error('Repository inventory exceeds the safe source budget; narrow the selected root.');
      files.push(path);
      contents.set(path, content);
      totalBytes += content.length;
    }
  }
  await walk(root);
  files.sort();
  const hash = createHash('sha256').update('chalko-source-v1\0');
  for (const path of files) {
    const content = contents.get(path);
    hash
      .update(`${Buffer.byteLength(path)}:${path}\0${content.length}:`)
      .update(content)
      .update('\0');
  }
  // Appended only when present, so revisions of repositories without large data files are unchanged.
  excludedData.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  for (const d of excludedData) hash.update(`data\0${Buffer.byteLength(d.path)}:${d.path}\0${d.bytes}:${d.hash}\0`);
  const revision = hash.digest('hex');
  const fileHashes = Object.fromEntries(
    files.map(path => [path, createHash('sha256').update(contents.get(path)).digest('hex')]),
  );
  // Review scopes hash line-ending-normalized text: a Git worktree checked out with CRLF holds the same source as an LF folder,
  // and raw hashes made every scope of a Claude desktop worktree look new. Raw fileHashes still bind snapshots and the revision.
  const fileReviewHashes = Object.create(null),
    fileReviewCrlfBytes = Object.create(null);
  for (const path of files) {
    const canonical = contents.get(path).toString('latin1').replace(/\r\n/g, '\n');
    fileReviewHashes[path] = createHash('sha256').update(canonical, 'latin1').digest('hex');
    fileReviewCrlfBytes[path] = 2 * canonical.length - canonical.replaceAll('\n', '').length;
  }
  const stack = new Set();
  const rawChecks = [];
  const packageSummaries = [];
  const packageDirs = [];
  let rootPackageManifest = null;
  const counts = new Map();
  let webTemplateHtml = false,
    webFramework = false;
  for (const path of files) {
    const group = path.includes('/') ? path.split('/')[0] : '(root)';
    counts.set(group, (counts.get(group) ?? 0) + 1);
    if (/\.(?:ts|tsx|mts|cts)$/.test(path) || /(?:^|\/)tsconfig[^/]*\.json$/.test(path)) stack.add('TypeScript');
    if (/\.(?:js|jsx|mjs|cjs)$/.test(path)) stack.add('JavaScript');
    // A missed real UI is worse than a false alarm (deliberate bias): markup, server templates and stylesheets count unless they sit
    // in an e-mail template folder; plain templates/ HTML counts once a web framework is present (decided after the loop).
    const emailDir = WEB_EMAIL_DIR.test(path);
    if (!emailDir && /\.html?$/i.test(path)) {
      if (/(?:^|\/)templates?\//i.test(path)) webTemplateHtml = true;
      else stack.add('Web frontend');
    }
    // A stray stylesheet in a backend repository is the accepted false alarm.
    if (!emailDir && (WEB_SERVER_TEMPLATE.test(path) || /\.(?:css|scss|sass|less)$/i.test(path)))
      stack.add('Web frontend');
    if (/\.(?:jsx|tsx|vue|svelte|astro)$/i.test(path) || WEB_CONFIG.test(path)) stack.add('Web frontend');
    if (WEB_FRAMEWORK_MANIFEST.test(path) && WEB_FRAMEWORK_TEXT.test(contents.get(path).toString('utf8')))
      webFramework = true;
    if (/\.py$/.test(path) || /(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|Pipfile)$/.test(path))
      stack.add('Python');
    if (/\.rs$/.test(path) || /(?:^|\/)Cargo\.toml$/.test(path)) stack.add('Rust');
    if (/\.go$/.test(path) || /(?:^|\/)go\.mod$/.test(path)) stack.add('Go');
    if (/\.(?:java|kt)$/.test(path) || /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/.test(path)) stack.add('JVM');
    if (/\.(?:csproj|vbproj|fsproj|slnx?)$/i.test(path)) stack.add('.NET');
    if (/\.sql$/.test(path) || /(?:^|\/)schema\.prisma$/.test(path)) stack.add('Database schema');
    if (/(?:^|\/)next\.config\.[^/]+$/.test(path)) stack.add('Next.js');
    if (/(?:^|\/)package\.json$/.test(path)) {
      let manifest;
      try {
        manifest = JSON.parse(
          contents
            .get(path)
            .toString('utf8')
            .replace(/^\uFEFF/, ''),
        );
      } catch {
        throw new Error(`Invalid package manifest: ${path}`);
      }
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
        throw new Error(`Invalid package manifest: ${path}`);
      stack.add('Node.js');
      const pkgFolder = dirname(path) === '.' ? '' : portable(dirname(path));
      packageDirs.push(pkgFolder);
      if (pkgFolder === '') rootPackageManifest = manifest;
      const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
      for (const [dependency, technology] of [
        ['next', 'Next.js'],
        ['react', 'React'],
        ['vue', 'Vue'],
        ['svelte', 'Svelte'],
        ['express', 'Express'],
        ['fastify', 'Fastify'],
        ['typescript', 'TypeScript'],
        ['playwright', 'Playwright'],
        ['@playwright/test', 'Playwright'],
        ['vitest', 'Vitest'],
        ['jest', 'Jest'],
      ]) {
        if (dependency in dependencies) stack.add(technology);
      }
      if (WEB_FRONTEND_DEPENDENCIES.some(dep => dep in dependencies)) {
        stack.add('Web frontend');
      }
      rawChecks.push(...packageChecks(path, manifest, root));
      packageSummaries.push(
        `${path}; dependencies: ${Object.keys(dependencies).slice(0, 30).join(', ') || '(none)'}; scripts: ${Object.keys(manifest.scripts ?? {}).join(', ') || '(none)'}`,
      );
    }
  }
  if (webTemplateHtml && webFramework) stack.add('Web frontend');
  const nonNode = nonNodeChecks(files, contents, root);
  rawChecks.push(...nonNode.checks);
  const pnpmWorkspaceText = contents.get('pnpm-workspace.yaml')?.toString('utf8') ?? null;
  const workspaces = {
    ...discoverNodeWorkspaces(rootPackageManifest, pnpmWorkspaceText, packageDirs),
    cargoWorkspaces: nonNode.cargoWorkspaces,
  };
  const { checks, deduplicatedChecks } = deduplicate
    ? deduplicateChecks(rawChecks, workspaces)
    : { checks: rawChecks, deduplicatedChecks: [] };
  const technologies = [...stack].sort();
  if (!counts.size) counts.set('(root)', 0);
  const areas = [...counts]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([id, count]) => ({ id, files: count, reviewRequired: true }));
  const sourceText = path => contents.get(path).toString('utf8');
  const computedImportFiles = files.filter(
    path => MODULE_SOURCE.test(path) && hasComputedModuleImports(sourceText(path)),
  );
  return {
    root,
    revision,
    gitHead: git.head,
    files,
    fileHashes,
    fileReviewHashes,
    fileReviewCrlfBytes,
    // What each covered source file does apart from comments and layout (behavior.mjs), so a later evaluation can tell them apart.
    behaviorHashes: Object.fromEntries(
      files.flatMap(file => {
        const hash = behaviorHash(sourceText(file), file);
        return hash ? [[file, hash]] : [];
      }),
    ),
    fileImports: moduleImports(files, sourceText),
    computedImportFiles,
    fileSizes: Object.fromEntries(files.map(file => [file, contents.get(file).length])),
    fileLineCounts: Object.fromEntries(files.map(file => [file, lineCount(contents.get(file))])),
    fileContextBytes: Object.fromEntries(
      files.map(file => [
        file,
        Buffer.byteLength(JSON.stringify({ path: file, hash: fileHashes[file], content: sourceText(file) })) + 1,
      ]),
    ),
    ignoredCount,
    excludedDirectories,
    excludedDirectoryCount,
    stack: technologies,
    areas,
    checks,
    workspaces,
    deduplicatedChecks,
    gitIgnoreApplied: git.paths !== null,
    rootGitignoreApplied: ignoreRules !== null,
    // Dependency files too large to review (lockfiles) keep their raw hash so protection can still see an edit to them.
    // Always present (possibly empty), so a manifest saved before this field existed can be told apart from one without such files.
    dependencyHashes: Object.fromEntries(excludedData.filter(d => isDependencyFile(d.path)).map(d => [d.path, d.hash])),
    // The install pin compares across checkouts (LF folder vs CRLF worktree), so it uses these, as it uses fileReviewHashes.
    dependencyReviewHashes: Object.fromEntries(
      excludedData.filter(d => isDependencyFile(d.path)).map(d => [d.path, d.reviewHash]),
    ),
    excludedDataRevision: excludedData.length
      ? createHash('sha256').update(JSON.stringify(excludedData)).digest('hex')
      : undefined,
    excludedDataFiles: excludedData.slice(0, 200).map(({ path, bytes }) => ({ path, bytes })),
    excludedDataFileCount: excludedData.length,
    excludedDataBytes: dataBytes,
    digest: summarize(
      root,
      revision,
      files,
      technologies,
      areas,
      checks,
      packageSummaries,
      git.paths !== null,
      excludedDirectories,
      excludedDirectoryCount,
      excludedData,
    ),
  };
}

/** Root package.json test scripts (test:accounts, test:native, …) that no required check runs. Watch, dev, coverage and update scripts
 * are left out: they do not finish or do not verify. Unconfigured scripts remain an explicit coverage gap unless configured in chalko.config.json. */
export async function unrunTestScripts(root, required = []) {
  return (await testScriptCoverage(root, required)).unrun;
}

/** Splits root test scripts that no required check names into `unrun` and `covered`: a covered script runs the same program with the
 * same flags (plus only extra `--import` preloads) on test-file globs that a script a required check runs already matches, as
 * `test:unit` ("node --test test/*.test.mjs") under `test` ("node --test test/**\/*.test.mjs"). Anything else (env assignments,
 * shell operators, other flags or programs) stays unrun, so the coverage gap is only narrowed where the file set is provably included. */
export async function testScriptCoverage(root, required = []) {
  let scripts;
  try {
    scripts = JSON.parse((await readFile(join(root, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')).scripts;
  } catch {
    return { unrun: [], covered: [] };
  }
  if (!scripts || typeof scripts !== 'object') return { unrun: [], covered: [] };
  const run = new Set(required.flatMap(c => c.command ?? []).map(String));
  const runners = [...run]
    .filter(n => typeof scripts[n] === 'string')
    .map(n => ({ name: n, parsed: parseTestScript(scripts[n]) }))
    .filter(r => r.parsed);
  const unrun = [],
    covered = [];
  for (const n of Object.keys(scripts).sort()) {
    if (!/^tests?(?:[:_-].+)?$/i.test(n) || /watch|dev|debug|coverage|update|snap/i.test(n) || run.has(n)) continue;
    const own = typeof scripts[n] === 'string' ? parseTestScript(scripts[n]) : null;
    const by = own && runners.find(r => scriptIncludes(r.parsed, own));
    if (by) covered.push({ script: n, by: by.name });
    else unrun.push(n);
  }
  return { unrun: unrun.slice(0, 20), covered: covered.slice(0, 20) };
}

function parseTestScript(text) {
  if (/&&|\|\||[;|<>$`]/.test(text)) return null;
  const tokens = [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
  if (!tokens.length || /^\w+=/.test(tokens[0]) || /^(?:cross-env|env)$/i.test(tokens[0])) return null;
  const flags = [],
    patterns = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^(?:--import|--require|-r)$/.test(t) && i + 1 < tokens.length) flags.push('--import=' + tokens[++i]);
    else if (t.startsWith('-')) flags.push(t.replace(/^--require=/, '--import='));
    else if (t.includes('*')) patterns.push(t.replace(/\\/g, '/').replace(/^\.\//, ''));
    else return null; // a bare file, directory or sub-command: not compared
  }
  return patterns.length ? { program: tokens[0], flags, patterns } : null;
}

function scriptIncludes(outer, inner) {
  if (outer.program !== inner.program) return false;
  const innerFlags = new Set(inner.flags);
  if (!outer.flags.every(f => innerFlags.has(f))) return false; // the required run must not narrow the selection
  if (!inner.flags.every(f => outer.flags.includes(f) || f.startsWith('--import='))) return false;
  const globs = outer.patterns.map(globRegex);
  return inner.patterns.every(p => globs.some(g => g.test(p)));
}

/** Matching a glob's own text against another glob's regex shows inclusion: each wildcard of the inner glob must be matched by a
 * wildcard of the outer one (`**\/` spans directories, `*` stays within one segment). */
function globRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (glob[i] === '*') re += '[^/]*';
    else re += glob[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

/** Source revision, excluding generated output, private state, dependencies and secret files. */
export async function fingerprint(root) {
  return (await inspectRepository(root)).revision;
}
