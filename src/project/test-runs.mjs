import { readFile, stat, lstat } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { delegatedScript, scriptTokens, npmWorkspaceArgs, passesArguments } from './script-policy.mjs';
import { cargoTestPackages } from './repository.mjs';
import {
  configSelection,
  coveredCommand,
  globRegex,
  markersLeftOut,
  mochaSelection,
  packageConfig,
  PYTEST_TAKES,
  pytestSelection,
} from './runner-config.mjs';

// Match required test commands conservatively. Custom scripts and unknown runner configuration do not attest test execution.
const MAX_BYTES = 1048576;
// A repository-relative path, or null outside the repository; '' is the root.
const absolute = p => /^(?:[A-Za-z]:)?[\\/]/.test(String(p));
// The built-in chalko:ui check names this Chalko installation's own script by absolute path. A script of the same name elsewhere,
// or inside the project, can run anything, so only this exact file is known to run no project tests.
const canonical = p => (process.platform === 'win32' ? resolve(p).replaceAll('\\', '/').toLowerCase() : resolve(p));
const OWN_UI_CHECK = canonical(fileURLToPath(new URL('../checks/ui/main.mjs', import.meta.url)));
const ownScript = (p, own) => absolute(p) && canonical(p) === own;
const within = (dir, path) => {
  if (absolute(path)) return null;
  const p = posix.normalize(posix.join(dir, String(path).replaceAll('\\', '/'))).replace(/\/$/, '');
  return p === '..' || p.startsWith('../') || posix.isAbsolute(p) ? null : p === '.' ? '' : p;
};
const under = (dir, path) => dir === '' || path.startsWith(dir + '/');
const shown = (dir, rest) => (dir ? dir + '/' : '') + rest;
const parentDir = path => (posix.dirname(path) === '.' ? '' : posix.dirname(path));
/** The folders above a file, the nearest first and without the root. */
const parents = path => {
  const dirs = [];
  for (let dir = parentDir(path); dir; dir = parentDir(dir)) dirs.push(dir);
  return dirs;
};
const NOT_DEPS = p => !/(?:^|\/)(?:node_modules|\.git|\.chalko|\.venv|venv|__pycache__|vendor|target)\//.test(p);
// Default discovery patterns. Node's test runner (22+, TypeScript where type stripping is on), Vitest, Jest, Mocha (test/ only, no
// recursion), pytest and unittest.
const NODE_DEFAULT =
    /(?:^|\/)(?:[^/]*[.\-_]test|test-[^/]*|test)\.[cm]?[jt]s$|(?:^|\/)test\/(?:.*\/)?[^/]+\.[cm]?[jt]s$/,
  NODE_SHOWN = '**/*.test.mjs (or -test, _test, test-*, test/**)';
const VITEST_DEFAULT = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/,
  JEST_DEFAULT = /(?:^|\/)__tests__\/(?:.*\/)?[^/]+\.[jt]sx?$|(?:^|\/)(?:[^/]*\.)?(?:test|spec)\.[jt]sx?$/;
// AVA: these names anywhere, and every file of a test folder but helpers, fixtures and names that start with an underscore.
const AVA_DEFAULT =
    /^(?:(?:src|source)\/)?test\.[cm]?js$|(?:^|\/)(?:test-[^/]*|[^/]*\.(?:test|spec))\.[cm]?js$|(?:^|\/)(?:tests?|__tests__)\/(?:.*\/)?[^/]+\.[cm]?js$/,
  AVA_IGNORED = /(?:^|\/)(?:_(?!_tests__\/)|(?:helper|fixture)s?\/)/;
const PYTEST_DEFAULT = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
// A conftest.py can leave files out.
const CONFTEST_SELECTS = /\b(?:collect_ignore(?:_glob)?|pytest_ignore_collect)\b/;
// It can also give tests a marker, or take tests out by one.
const CONFTEST_MARKS =
  /\b(?:add_marker|pytest_collection_modifyitems|pytest_itemcollected|pytest_generate_tests|pytest_plugins)\b/;
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+)?import[ \t]*(\([^)]*\)|[^\n#]+)/gm;
const PYTEST_CONFIGS = [
  'pytest.ini',
  '.pytest.ini',
  'pyproject.toml',
  'tox.ini',
  'setup.cfg',
  'pytest.toml',
  '.pytest.toml',
];
const NODE_VALUES = new Set([
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
  '--env-file',
  '--conditions',
  '-C',
  '--input-type',
  '--watch-path',
  '--test-isolation',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-global-setup',
]);
// Options that run some of a file's tests. Which ones is not read here, so a check with one is no evidence that a test ran.
const NODE_FILTER = /^--test-(?:name-pattern|skip-pattern|only|shard)(?:=|$)/;
const MOCHA_FILTER = /^(?:-g|--grep|-f|--fgrep|-i|--invert|--ignore|--exclude)(?:=|$)/;
const MOCHA_VALUES = new Set([
  '-r',
  '--require',
  '-R',
  '--reporter',
  '-t',
  '--timeout',
  '-u',
  '--ui',
  '--file',
  '-g',
  '--grep',
  '-f',
  '--fgrep',
  '-O',
  '--reporter-option',
  '--reporter-options',
  '-s',
  '--slow',
  '-j',
  '--jobs',
  '--spec',
]);
// Options whose value is the next word: read as a test path or name, it would look like a filter.
const UNIT_VALUES = {
  jest: /^(?:--(?:env|testEnvironment|maxWorkers|maxConcurrency|coverageReporters|coverageDirectory|coverageProvider|collectCoverageFrom|reporters|outputFile|testTimeout|setupFilesAfterEnv|seed)|-w)$/,
  vitest:
    /^--(?:environment|reporter|outputFile|pool|maxWorkers|minWorkers|maxConcurrency|testTimeout|hookTimeout|teardownTimeout|retry|coverage\.(?:provider|reporter|reportsDirectory))$/,
};
// Options of Jest that take no value, so a word after them is a path.
const JEST_FLAGS = /^(?:--(?:ci|coverage|verbose|silent|runInBand|passWithNoTests|forceExit|detectOpenHandles)|-i)$/;
const TAPE_VALUES = new Set(['-r', '--require', '--import']);
const AVA_VALUES = new Set(['--timeout', '-T', '--concurrency', '-c']);
const AVA_KEYS = new Set(
  'cache concurrency environmentVariables failFast failWithoutAssertions nodeArguments require serial snapshotDir timeout tap utilizeParallelBuilds verbose watchMode workerThreads'.split(
    ' ',
  ),
);
const RUNNERS = ['ava', 'c8', 'jest', 'mocha', 'nyc', 'tape', 'vitest'];
const PYTEST_VALUES = new Set([
  '-k',
  '-m',
  '-p',
  '-n',
  '--ignore',
  '--deselect',
  '--junitxml',
  '--maxfail',
  '--tb',
  '--durations',
  '--basetemp',
  '--cov-report',
  '--log-level',
]);
const GO_VALUES = new Set([
  '-run',
  '-bench',
  '-count',
  '-timeout',
  '-cpu',
  '-parallel',
  '-tags',
  '-coverprofile',
  '-covermode',
  '-coverpkg',
  '-p',
  '-o',
  '-exec',
  '-ldflags',
  '-gcflags',
  '-skip',
  '-shuffle',
]);
const QUIET = new Set([
  'tsc',
  'eslint',
  'prettier',
  'biome',
  'stylelint',
  'xo',
  'standard',
  'oxlint',
  'size-limit',
  'publint',
  'attw',
  'knip',
  'vue-tsc',
  'svelte-check',
  'echo',
  'cd',
  'chdir',
  'pushd',
  'popd',
  'rm',
  'rimraf',
  'del',
  'mkdir',
  'cp',
  'mv',
  'copy',
  'exit',
  'true',
  'false',
  'set',
  'export',
  'next',
  'vite',
  'webpack',
  'rollup',
  'esbuild',
  'tsup',
  'tsdown',
  'unbuild',
  'git',
  'cat',
  'type',
  'test',
  '[',
  'node-gyp',
]);
const program = t =>
  t
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(?:cmd|exe|bat|ps1)$/, '');
// A successful && chain ran each command. Branches, pipelines and background commands need execution evidence.
function segments(text) {
  const commands = [];
  let current = '',
    quote = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === '\\' && text[index + 1] === quote) current += text[++index];
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === '&' && text[index + 1] === '&') {
      commands.push(current.trim());
      current = '';
      index++;
    } else if (/[;&|<>\r\n]/.test(char)) return null;
    else current += char;
  }
  if (quote) return null;
  commands.push(current.trim());
  return commands.every(command => command && !/^(?:cd|chdir|pushd|popd)\b/i.test(command)) ? commands : null;
}
// What a script that may start tests names: a test runner, a package manager's test script, or a test file. A script whose text,
// and the text of the local scripts it imports or names, holds none of these, such as a build script, runs no tests.
const NAMES_TESTS =
  /\bnode:test\b|--test\b|\b(?:vitest|jest|mocha|ava|uvu|tap|playwright|cypress|pytest|unittest|jasmine|karma)\b|\b(?:npm|pnpm|yarn|bun)\b[^\n]{0,40}\btest\b|\b(?:go|cargo|deno|bun)\s+test\b|\.(?:test|spec)\.[cm]?[jt]sx?\b|['"`](?:\.\/)?(?:test|tests|__tests__|spec)\b/i;
const LOCAL_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const SCRIPT_PATH = /['"`]((?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:[cm]?[jt]s|sh))['"`]/g;
const MAX_SCRIPTS = 40;
const MAX_MODULES = 400;

/** Known test-runner selections for required checks, with opaque commands reported separately. unknownTests says whether an
 * opaque command may run tests: a test wrapper, make or a package manager may, while node --check and a script that names no
 * test runner or test file do not. unread names the opaque commands that may. */
export async function testRuns(root, { entries, tests }) {
  const required = entries.filter(e => e.required !== false),
    specs = [],
    opaque = [],
    unread = [],
    locations = [];
  const exists = async (p, dir) => {
    try {
      const s = await stat(join(root, p));
      return dir ? s.isDirectory() : s.isFile();
    } catch {
      return false;
    }
  };
  const read = async p => {
    try {
      const s = await stat(join(root, p));
      return s.isFile() && s.size <= MAX_BYTES ? await readFile(join(root, p), 'utf8') : null;
    } catch {
      return null;
    }
  };
  const configText = async (cwd, names) => {
    for (const n of names) {
      const t = await read(shown(cwd, n));
      if (t !== null) return { name: shown(cwd, n), text: t };
    }
    return null;
  };
  // The test runner a file of node_modules starts, as in node --experimental-vm-modules node_modules/jest/bin/jest.js.
  const runnerOf = async (cwd, file) => {
    const [, linked, name, bin] =
      /^node_modules\/(?:\.bin\/([\w-]+)$|([\w-]+)\/(.+)$)/.exec(within('', file) ?? '') ?? [];
    if (linked) return RUNNERS.includes(linked) ? linked : null;
    if (!RUNNERS.includes(name)) return null;
    const own = packageConfig(await read(shown(cwd, 'node_modules/' + name + '/package.json')), 'bin');
    const bins = own ? JSON.parse(own.text) : null;
    const path = typeof bins === 'string' ? bins : bins?.[name];
    return typeof path === 'string' && within('', path) === bin ? name : null;
  };
  // Whether a script may start tests, from its text and the local scripts it imports or names. One Chalko cannot read may.
  const namesTests = async (file, cwd) => {
    const seen = new Set([file]),
      queue = [file];
    while (queue.length) {
      if (seen.size > MAX_SCRIPTS) return true;
      const path = queue.shift(),
        text = await read(path);
      if (text === null || NAMES_TESTS.test(text)) return true;
      const near = [];
      for (const [, spec] of text.matchAll(LOCAL_IMPORT)) near.push(within(parentDir(path), spec));
      for (const [, named] of text.matchAll(SCRIPT_PATH)) near.push(within(parentDir(path), named), within(cwd, named));
      for (const next of near)
        if (next !== null && !seen.has(next) && (await exists(next, false))) {
          seen.add(next);
          queue.push(next);
        }
    }
    return false;
  };
  // The Python test files that may hold a test with one of the markers: it is written there, or in a file of the project they
  // import, which can name it or put it on a base class.
  const markedTests = async markers => {
    const names = new RegExp('\\.\\s*(?:' + markers.join('|') + ')\\b');
    const uses = text => /\b(?:pytest|mark)\b/.test(text) && names.test(text);
    const marked = new Set();
    for (const test of tests.filter(path => /\.py$/.test(path))) {
      const seen = new Set([test]);
      for (const path of seen) {
        const text = await read(path);
        if (text === null || uses(text) || seen.size > MAX_MODULES) {
          marked.add(test);
          break;
        }
        for (const [, dots = '', from = '', imported] of text.matchAll(PYTHON_IMPORT)) {
          const above = dots.length > 1 ? '../'.repeat(dots.length - 1) : '';
          const modules = imported.match(/[\w.]+/g) ?? [];
          const wanted = from || dots ? ['', ...modules.map(name => '/' + name)].map(end => from + end) : modules;
          const folders = dots
            ? [within(parentDir(path), above || '.')]
            : ['', ...parents(path)].flatMap(dir => [dir, shown(dir, 'src')]);
          for (const folder of folders)
            for (const module of folder === null ? [] : wanted)
              for (const end of ['.py', '/__init__.py']) {
                const file = within(folder, (module.replaceAll('.', '/') + end).replace(/^\//, ''));
                if (file && !seen.has(file) && (await exists(file, false))) seen.add(file);
              }
        }
      }
    }
    return marked;
  };
  for (const entry of required) {
    const id = entry.id ?? 'check',
      add = (match, where) => {
        specs.push(match);
        if (where) locations.push(where + ' (required check `' + id + '`)');
      },
      unknown = (why, tests = true) => {
        opaque.push('`' + id + '`: ' + why);
        if (tests) unread.push('`' + id + '`: ' + why);
      };
    // The script is read apart from the command that runs it, so with words of that command's added it may run fewer tests than
    // it says. None of what the check says it runs counts then.
    let narrowed = false;
    const passed = name => {
      narrowed = true;
      unknown(name + ' passes arguments to a script, which can choose its tests');
    };
    // One shell command: a known test runner, a script file, an npm delegation (already resolved into entry.scripts) or unknown.
    const segment = async (text, cwd) => {
      let words;
      try {
        words = Array.isArray(text) ? text.map(String) : scriptTokens(text);
      } catch {
        return unknown('unreadable script');
      }
      while (
        words.length &&
        (/^[A-Za-z_]\w*=/.test(words[0]) ||
          ['cross-env', 'npx', 'env'].includes(program(words[0])) ||
          words[0] === 'exec')
      )
        words.shift();
      if (!words.length) return;
      const name = program(words[0]),
        args = words.slice(1);
      if (name === 'npm') {
        if (npmWorkspaceArgs(args)) return unknown('npm workspace scripts select their own tests');
        const sub = args.find(a => !a.startsWith('-'));
        if (sub === 'exec' || sub === 'x')
          return segment(
            args.slice(args.indexOf(sub) + 1).filter(a => a !== '--'),
            cwd,
          );
        if (['run', 'run-script', 'test', 't', 'tst'].includes(sub ?? '') && passesArguments(words))
          return passed(name);
        return;
      }
      if (name === 'pnpm' || name === 'yarn') {
        // As with npm, the package script is already in entry.scripts.
        const script = delegatedScript(words);
        if (script && passesArguments(words)) return passed(name);
        if (script && (entry.scripts ?? []).length) return;
        if (args[0] === 'exec') return segment(args.slice(1), cwd);
      }
      if (
        [
          'pnpm',
          'yarn',
          'bun',
          'deno',
          'make',
          'just',
          'playwright',
          'cypress',
          'dotnet',
          'mvn',
          'gradle',
          'gradlew',
          'tox',
          'nox',
          'rake',
          'bundle',
          'phpunit',
          'turbo',
          'nx',
          'lerna',
        ].includes(name)
      )
        return unknown(words.slice(0, 3).join(' ') + ' selects its own tests');
      if (QUIET.has(name)) return;
      if (name === 'node' || name === 'tsx' || name === 'ts-node') {
        const positional = [];
        let test = false;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (positional.length && !test) {
            positional.push(a);
            continue;
          }
          if (a === '--test') {
            test = true;
            continue;
          }
          if (/^(?:-e|--eval|-p|--print)$/.test(a)) return unknown('node evaluates inline code');
          // node --check reads a script's syntax and runs none of it.
          if (/^(?:-c|--check)$/.test(a) && !args.includes('--test')) return;
          if (a.startsWith('-')) {
            if (NODE_VALUES.has(a)) i++;
            continue;
          }
          positional.push(a);
        }
        if (test) {
          if (args.some(a => NODE_FILTER.test(a))) return unknown('node --test with filters');
          if (!positional.length)
            return add(
              t => under(cwd, t) && NOT_DEPS(t) && NODE_DEFAULT.test(t.slice(cwd ? cwd.length + 1 : 0)),
              shown(cwd, NODE_SHOWN) + ' under node --test',
            );
          for (const pat of positional) {
            const p = within(cwd, pat);
            if (p === null) continue;
            if (/[*?{]/.test(pat)) {
              const r = globRegex(p);
              add(t => r.test(t), p + ' (node --test)');
            } else if (await exists(p, true))
              add(
                t => under(p, t) && NODE_DEFAULT.test(t.slice(p ? p.length + 1 : 0)),
                shown(p, NODE_SHOWN) + ' under node --test',
              );
            else add(t => t === p, null);
          }
          return;
        }
        if (!positional.length)
          return args.every(a => /^(?:-v|--version)$/.test(a)) ? undefined : unknown('node without a script');
        const runner = name === 'node' ? await runnerOf(cwd, positional[0]) : null;
        if (runner) return segment([runner, ...positional.slice(1)], cwd);
        // Chalko's own rendered UI check (chalko:ui) runs no project tests.
        if (ownScript(positional[0], OWN_UI_CHECK)) return;
        if (absolute(positional[0])) return unknown('runs ' + positional[0] + ', outside the repository');
        const file = within(cwd, positional[0]);
        if (file === null || !(await exists(file, false))) return unknown('cannot find ' + positional[0]);
        if (tests.includes(file)) return add(t => t === file, null);
        return unknown(file + ' selects its own tests', await namesTests(file, cwd));
      }
      if (name === 'c8' || name === 'nyc') {
        const command = coveredCommand(args);
        return command ? segment(command, cwd) : unknown(name + ' with options Chalko does not read');
      }
      if (name === 'tape') {
        const files = [];
        for (let i = 0; i < args.length; i++) {
          if (/^(?:-i|--ignore|--ignore-pattern|--only)(?:=|$)/.test(args[i])) return unknown('tape with filters');
          if (!args[i].startsWith('-')) files.push(args[i]);
          else if (TAPE_VALUES.has(args[i])) i++;
        }
        if (!files.length) return unknown('tape without a test file');
        for (const file of files) {
          const p = within(cwd, file);
          if (p === null) continue;
          const matches = /[*?{[]/.test(file) ? globRegex(p) : null;
          if (matches) add(t => matches.test(t) && NOT_DEPS(t), p + ' (tape)');
          else add(t => t === p, null);
        }
        return;
      }
      if (name === 'ava') {
        for (const ext of ['js', 'cjs', 'mjs'])
          if (await exists(shown(cwd, 'ava.config.' + ext), false))
            return unknown('ava patterns set in ava.config.' + ext);
        const set = packageConfig(await read(shown(cwd, 'package.json')), 'ava');
        if (set && !Object.keys(JSON.parse(set.text) ?? {}).every(key => AVA_KEYS.has(key)))
          return unknown('ava patterns set in ' + shown(cwd, 'package.json'));
        for (let i = 0; i < args.length; i++) {
          if (!args[i].startsWith('-') || /^(?:-m|--match|--config)(?:=|$)/.test(args[i]))
            return unknown('ava with patterns or another configuration');
          if (AVA_VALUES.has(args[i])) i++;
        }
        const rel = t => (cwd ? t.slice(cwd.length + 1) : t);
        return add(
          t => under(cwd, t) && NOT_DEPS(t) && AVA_DEFAULT.test(rel(t)) && !AVA_IGNORED.test(rel(t)),
          shown(cwd, '**/*.test.js, **/test-*.js or test/**/*.js') + ' under ava',
        );
      }
      if (name === 'vitest' || name === 'jest') {
        const takes = UNIT_VALUES[name];
        // Both runners take --test-name-pattern for --testNamePattern.
        const options = args.map(a =>
          a.replace(/^--[^=]+/, option => option.replace(/(?<=\w)-(\w)/g, (_, letter) => letter.toUpperCase())),
        );
        if (
          options.some(a =>
            /^(?:-h|-v|--help|--version|--list|--listTests|--showConfig|--clearCache|--init)(?:=|$)/.test(a),
          )
        )
          return unknown(name + ' command does not establish test execution');
        const sub = options.filter(
          (a, i) =>
            !a.startsWith('-') &&
            !(name === 'vitest' && ['run', 'watch', 'dev'].includes(a)) &&
            !(i > 0 && takes.test(options[i - 1])),
        );
        // Words before the options, and after Jest's flags, are parts of paths: a test whose path holds one runs. Another one may:
        // Jest reads a word as a pattern, and for the folders above the project too.
        const first = options.findIndex(
          a => sub.includes(a) || !(name === 'jest' ? JEST_FLAGS : /^(?:run|watch|dev)$/).test(a),
        );
        const paths =
          sub.length &&
          options.slice(first, first + sub.length).every((a, i) => a === sub[i] && /^\w[\w./-]*$/.test(a));
        const picked = t => !sub.length || sub.some(path => (cwd ? t.slice(cwd.length + 1) : t).includes(path));
        const pick = (match, where) => {
          add(t => match(t) && picked(t), sub.length ? null : where);
          if (tests.some(t => match(t) && !picked(t))) unknown(name + ' with filters or another configuration');
        };
        if (
          (sub.length && !paths) ||
          (name === 'vitest' && /^(?:related|bench|list|init|typecheck)$/.test(sub[0])) ||
          options.some(a =>
            /^(?:-c|--config|--root|-r|--dir|--project|--workspace|--rootDir|--roots|--testMatch|--testRegex|--selectProjects|--testPathPattern|--testPathPatterns|--testPathIgnorePatterns|-t|--testNamePattern|--exclude|--include|--shard|--runTestsByPath|--findRelatedTests|--onlyChanged|-o|--changedSince|--onlyFailures|-f|--changed|--projects|--ignoreProjects|--filter)(?:=|$)/.test(
              a,
            ),
          )
        )
          return unknown(name + ' with filters or another configuration');
        const names =
          name === 'vitest'
            ? [
                'vitest.config.ts',
                'vitest.config.mts',
                'vitest.config.cts',
                'vitest.config.js',
                'vitest.config.mjs',
                'vitest.config.cjs',
                'vite.config.ts',
                'vite.config.mts',
                'vite.config.cts',
                'vite.config.js',
                'vite.config.mjs',
                'vite.config.cjs',
              ]
            : [
                'jest.config.js',
                'jest.config.ts',
                'jest.config.mjs',
                'jest.config.cjs',
                'jest.config.cts',
                'jest.config.json',
              ];
        if (
          name === 'vitest' &&
          (
            await Promise.all(
              ['ts', 'js', 'mts', 'cts', 'mjs', 'cjs'].map(ext => exists(shown(cwd, 'vitest.workspace.' + ext), false)),
            )
          ).some(Boolean)
        )
          return unknown('vitest workspace selects its own tests');
        const candidates = await Promise.all(
          names.map(file =>
            lstat(join(root, shown(cwd, file)))
              .then(info => ({ file, info }))
              .catch(error => (error.code === 'ENOENT' ? null : { file, info: null })),
          ),
        );
        const present = candidates.filter(Boolean);
        if (present.some(item => !item.info?.isFile() || item.info.nlink !== 1))
          return unknown(name + ' configuration is not an ordinary file');
        if (present.length > 1) return unknown(name + ' has multiple runner configs');
        const config = present.length
          ? await configText(
              cwd,
              present.map(item => item.file),
            )
          : null;
        if (present.length && !config) return unknown(name + ' configuration is unreadable');
        const own = name === 'jest' ? packageConfig(await read(shown(cwd, 'package.json')), 'jest') : null;
        if (own && config) return unknown('jest has multiple runner configs');
        const settings = own ?? config;
        if (settings) {
          const selection = configSelection(name, settings);
          if (!selection)
            return unknown(name + ' patterns set in ' + (own ? shown(cwd, 'package.json') : settings.name));
          if (selection.include || selection.exclude.length) {
            const inc = selection.include?.map(globRegex) ?? [name === 'vitest' ? VITEST_DEFAULT : JEST_DEFAULT],
              exc = selection.exclude,
              rel = t => (cwd ? t.slice(cwd.length + 1) : t);
            return pick(
              t =>
                under(cwd, t) &&
                NOT_DEPS(t) &&
                !/(?:^|\/)\.[^/]/.test(rel(t)) &&
                inc.some(r => r.test(rel(t))) &&
                !exc.some(r => r.test(rel(t))),
              shown(cwd, selection.include?.join(', ') || 'runner patterns') +
                ' under ' +
                name +
                ' (' +
                settings.name +
                ')',
            );
          }
        }
        const r = name === 'vitest' ? VITEST_DEFAULT : JEST_DEFAULT;
        return pick(
          t => under(cwd, t) && NOT_DEPS(t) && r.test(t),
          shown(
            cwd,
            name === 'vitest' ? '**/*.{test,spec}.{js,ts,jsx,tsx}' : '**/*.{test,spec}.{js,ts} or __tests__/**',
          ) +
            ' under ' +
            name,
        );
      }
      if (name === 'mocha') {
        const rc = await configText(
          cwd,
          ['.js', '.cjs', '.json', '.jsonc', '.yml', '.yaml'].map(ext => '.mocharc' + ext),
        );
        const own = packageConfig(await read(shown(cwd, 'package.json')), 'mocha');
        // Mocha merges the two.
        if (rc && own) return unknown('mocha patterns set in ' + rc.name + ' and ' + shown(cwd, 'package.json'));
        const config = rc ?? own;
        const selection = config ? mochaSelection(config) : { spec: [], recursive: false, extension: null };
        if (!selection) return unknown('mocha patterns set in ' + config.name);
        const specs2 = [];
        let { recursive, extension } = selection;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (/^--extension(?:=|$)/.test(a)) {
            extension = [...(extension ?? []), ...(a.split('=')[1] ?? args[++i] ?? '').replace(/^\./, '').split(',')];
            continue;
          }
          if (a === '--recursive') {
            recursive = true;
            continue;
          }
          if (a === '--spec') {
            specs2.push(args[++i]);
            continue;
          }
          if (a.startsWith('--config')) return unknown('mocha with another configuration');
          if (MOCHA_FILTER.test(a)) return unknown('mocha with filters');
          if (a.startsWith('-')) {
            if (MOCHA_VALUES.has(a)) i++;
            continue;
          }
          specs2.push(a);
        }
        // Which of the two wins, or whether both run, differs between Mocha's versions.
        if (specs2.length && selection.spec.length) return unknown('mocha patterns set in ' + config.name);
        specs2.push(...selection.spec);
        if (!specs2.length) specs2.push('test');
        const kinds = extension ?? ['js', 'cjs', 'mjs'];
        for (const s of specs2.filter(Boolean)) {
          const p = within(cwd, s);
          if (p === null) continue;
          if (/[*?{]/.test(s)) {
            const r = globRegex(p);
            add(t => r.test(t), p + ' (mocha)');
          } else if ((await exists(p, true)) || s === 'test')
            add(
              t =>
                under(p, t) &&
                kinds.some(kind => t.endsWith('.' + kind)) &&
                (recursive || !t.slice(p.length + 1).includes('/')),
              shown(p, (recursive ? '**/*.' : '*.') + kinds.join(' or .')) + ' under mocha',
            );
          else add(t => t === p, null);
        }
        return;
      }
      const python = ['python', 'python3', 'py'].includes(name);
      let pyModule = null,
        pyModuleRest = [];
      if (python) {
        let idx = 0;
        while (idx < args.length && /^-(?:3(?:\.\d+)?|2(?:\.\d+)?|[IBEsSOuvq]+)$/.test(args[idx])) idx++;
        if (args[idx] === '-m' && args[idx + 1]) {
          pyModule = args[idx + 1];
          pyModuleRest = args.slice(idx + 2);
        }
      }
      if (pyModule === 'unittest') {
        const rest = pyModuleRest;
        if (rest.some(a => a.startsWith('-k'))) return unknown('unittest with filters');
        if (!rest.length || rest[0] === 'discover') {
          let start = '.',
            pattern = 'test*.py';
          for (let i = 1; i < rest.length; i++) {
            if (rest[i] === '-s' || rest[i] === '--start-directory') start = rest[++i];
            else if (rest[i] === '-p' || rest[i] === '--pattern') pattern = rest[++i];
            else if (rest[i] === '-t') i++;
          }
          const p = within(cwd, start ?? '.'),
            r = globRegex(pattern ?? 'test*.py');
          if (p === null) return;
          return add(
            t => under(p, t) && NOT_DEPS(t) && r.test(t.split('/').pop()),
            shown(p, '**/' + pattern) + ' under unittest',
          );
        }
        for (const m of rest.filter(a => !a.startsWith('-'))) {
          const p = within(cwd, m.split('.').join('/'));
          if (p !== null) add(t => t === p + '.py' || under(p, t), null);
        }
        return;
      }
      if (name === 'pytest' || name === 'py.test' || pyModule === 'pytest') {
        const rest = python ? pyModuleRest : args,
          paths = [],
          without = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (/^(?:-c|--rootdir|-o|--override-ini|--pyargs)(?:=|$)/.test(a))
            return unknown('pytest with another configuration');
          if (a === '-m' && markersLeftOut(rest[i + 1])) {
            without.push(...markersLeftOut(rest[++i]));
            continue;
          }
          if (/^(?:--collect-only|--co|--help|-h|--version|-V|-k|-m|--ignore|--ignore-glob|--deselect)(?:=|$)/.test(a))
            return unknown('pytest with filters or non-executing options');
          if (a.startsWith('-')) {
            // --cov takes a value too, but may stand alone.
            if (PYTEST_VALUES.has(a) || PYTEST_TAKES.test(a) || (a === '--cov' && /^[^-]/.test(rest[i + 1] ?? ''))) i++;
            continue;
          }
          paths.push(a.split('::')[0]);
        }
        const targets = (paths.length ? paths : ['.']).map(path => within(cwd, path));
        if (targets.includes(null)) return unknown('pytest target outside the project');
        const isDirectory = await Promise.all(targets.map(path => exists(path, true)));
        const configDirs = new Set();
        for (const start of [cwd, ...targets.map((path, index) => (isDirectory[index] ? path : parentDir(path)))]) {
          for (let dir = start; !configDirs.has(dir); dir = parentDir(dir)) {
            configDirs.add(dir);
            if (!dir) break;
          }
        }
        /** @type {(ReturnType<typeof pytestSelection> & { dir: string, path: string })[]} */
        const sections = [];
        for (const dir of configDirs) {
          for (const name of PYTEST_CONFIGS) {
            const path = shown(dir, name);
            try {
              if (!(await lstat(join(root, path))).isFile())
                return unknown('pytest configuration could not be inspected: ' + path);
            } catch (error) {
              if (error.code === 'ENOENT') continue;
              return unknown('pytest configuration could not be inspected: ' + path);
            }
            const text = await read(path),
              selection = text === null ? null : pytestSelection(name, text);
            if (!selection) return unknown('pytest execution or selection depends on ' + path);
            if (selection.section) sections.push({ ...selection, dir, path });
          }
        }
        for (const section of sections) without.push(...section.without);
        // A plugin can give tests a marker of its own, such as asyncio; one the project declares is written on its tests.
        const strange = without.find(marker => !sections.some(section => section.markers.includes(marker)));
        if (strange)
          return unknown(
            'pytest execution or selection depends on the marker ' + strange + ', which no setting declares',
          );
        const testFolders = new Set(['']);
        for (const test of tests)
          if (/\.py$/.test(test)) for (let dir = parentDir(test); dir; dir = parentDir(dir)) testFolders.add(dir);
        for (const dir of testFolders) {
          const text = (await read(shown(dir, 'conftest.py'))) ?? '';
          if (CONFTEST_SELECTS.test(text) || (without.length && CONFTEST_MARKS.test(text)))
            return unknown('pytest execution or selection depends on ' + shown(dir, 'conftest.py'));
        }
        const marked = without.length ? await markedTests(without) : new Set();
        const known = (match, where) => {
          add(t => match(t) && !marked.has(t), marked.size ? null : where);
          if (tests.some(t => match(t) && marked.has(t)))
            unknown('pytest leaves out tests marked ' + [...new Set(without)].join(' or '));
        };
        const collects = (section, path, test) =>
          under(path, test) &&
          NOT_DEPS(test) &&
          /\.py$/.test(test) &&
          (section?.files ? section.files.test(posix.basename(test)) : PYTEST_DEFAULT.test(test)) &&
          !(
            section?.skipped &&
            parentDir(test)
              .slice(path ? path.length + 1 : 0)
              .split('/')
              .some(folder => section.skipped.test(folder))
          );
        /** What pytest runs with one of the settings, or with none. */
        const selected = async section => {
          let own = { paths: targets, folders: isDirectory };
          // testpaths count for pytest without a path, run from the folder of the config; the ones that do not exist are left out.
          if (section?.testpaths.length && !paths.length && section.dir === cwd) {
            const named = section.testpaths.map(path => within(cwd, path));
            const folders = await Promise.all(named.map(path => exists(path, true)));
            const files = await Promise.all(named.map(path => exists(path, false)));
            const there = named
              .map((path, i) => ({ path, folder: folders[i] }))
              .filter((_, i) => folders[i] || files[i]);
            if (there.length)
              own = { paths: there.map(({ path }) => path), folders: there.map(({ folder }) => folder) };
          }
          return own.paths.map((path, i) =>
            /\.py$/.test(path) && !own.folders[i]
              ? { test: test => test === path, where: null }
              : {
                  test: test => collects(section, path, test),
                  where:
                    shown(
                      path,
                      section?.files ? '**/*.py named as in ' + section.path : '**/test_*.py or **/*_test.py',
                    ) + ' under pytest',
                },
          );
        };
        if (sections.length < 2 || !sections.some(section => section.selects)) {
          for (const { test, where } of await selected(sections.find(section => section.selects))) known(test, where);
          return;
        }
        // pytest reads one file, by rules that differ between its versions, so a test runs for certain when it does with each.
        const readings = await Promise.all(sections.map(selected));
        const picks = (reading, path) => reading.some(({ test }) => test(path));
        known(path => readings.every(reading => picks(reading, path)), null);
        if (tests.some(path => readings.some(r => picks(r, path)) && !readings.every(r => picks(r, path))))
          return unknown('pytest execution or selection depends on ' + sections.map(({ path }) => path).join(' and '));
        return;
      }
      if (python) {
        const pos = args.filter(a => !a.startsWith('-'));
        if (pyModule || args[0] === '-m' || args[0] === '-c' || !pos.length)
          return unknown(words.slice(0, 3).join(' ') + ' runs a module or inline code');
        const file = within(cwd, pos[0]);
        if (file === null || !(await exists(file, false))) return unknown('cannot find ' + pos[0]);
        return tests.includes(file) ? add(t => t === file, null) : unknown(file + ' selects its own tests');
      }
      if (name === 'go' && args[0] === 'test') {
        const pkgs = [];
        for (let i = 1; i < args.length; i++) {
          const a = args[i];
          if (/^(?:-run|-skip|-list|-c|-h|-help|--help)(?:=|$)/.test(a))
            return unknown('go test with filters or compile-only options');
          if (a.startsWith('-')) {
            if (GO_VALUES.has(a)) i++;
            continue;
          }
          pkgs.push(a);
        }
        for (const pk of pkgs.length ? pkgs : ['.']) {
          if (!/^\.\.?(?:\/|$)/.test(pk)) return unknown('go test of ' + pk);
          const recursive = pk.endsWith('/...') || pk === '...',
            p = within(cwd, pk.replace(/\/?\.\.\.$/, '') || '.');
          if (p === null) continue;
          const nestedGoMods = new Set();
          if (recursive) {
            const subDirs = new Set();
            for (const t of tests) {
              if (!/_test\.go$/.test(t) || !under(p, t)) continue;
              const rel = p ? t.slice(p.length + 1) : t;
              const segs = rel.split('/').slice(0, -1);
              for (let k = 1; k <= segs.length; k++) subDirs.add(shown(p, segs.slice(0, k).join('/')));
            }
            for (const dir of subDirs) if (await exists(shown(dir, 'go.mod'), false)) nestedGoMods.add(dir);
          }
          add(
            t => {
              if (!/_test\.go$/.test(t)) return false;
              if (!recursive) return (posix.dirname(t) === '.' ? '' : posix.dirname(t)) === p;
              if (!under(p, t)) return false;
              const rel = p ? t.slice(p.length + 1) : t;
              const segs = rel.split('/').slice(0, -1);
              if (segs.some(s => /^[._]/.test(s) || s === 'testdata' || s === 'vendor')) return false;
              for (let k = 1; k <= segs.length; k++)
                if (nestedGoMods.has(shown(p, segs.slice(0, k).join('/')))) return false;
              return true;
            },
            shown(p, recursive ? '**/*_test.go' : '*_test.go') + ' under go test',
          );
        }
        return;
      }
      if (name === 'cargo' && ['test', 'nextest'].includes(args[0])) {
        const nextest = args[0] === 'nextest';
        if (nextest && args[1] !== 'run') return unknown('cargo nextest without run subcommand');
        const rest = nextest ? args.slice(2) : args.slice(1);
        const SAFE_CARGO = new Set([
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
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (SAFE_CARGO.has(a)) continue;
          if (/^(?:--color|--jobs)(?:=|$)|^-j$/.test(a)) {
            if (!a.includes('=')) i++;
            continue;
          }
          return unknown('cargo ' + args[0] + ' with filters or partial-target flags');
        }
        const cargoText = await read(shown(cwd, 'Cargo.toml'));
        const subDirs = new Set();
        for (const t of tests) {
          if (!/\.rs$/.test(t) || !under(cwd, t)) continue;
          const rel = cwd ? t.slice(cwd.length + 1) : t;
          const segs = rel.split('/').slice(0, -1);
          for (let k = 1; k <= segs.length; k++) subDirs.add(segs.slice(0, k).join('/'));
        }
        const childCrateRels = [];
        for (const relDir of subDirs)
          if (await exists(shown(cwd, relDir + '/Cargo.toml'), false)) childCrateRels.push(relDir);
        const packages = cargoText
          ? cargoTestPackages(cargoText, childCrateRels, {
              all: rest.includes('--workspace') || rest.includes('--all'),
            })
          : null;
        if (!packages?.length) return unknown('cargo package selection could not be established');
        const covered = new Set(packages),
          crates = new Set(childCrateRels);
        return add(
          t => {
            if (!under(cwd, t) || !NOT_DEPS(t) || !/\.rs$/.test(t)) return false;
            const rel = cwd ? t.slice(cwd.length + 1) : t;
            for (let dir = posix.dirname(rel); dir !== '.'; dir = posix.dirname(dir))
              if (crates.has(dir)) return covered.has(dir);
            return covered.has('.');
          },
          shown(cwd, 'tests/*.rs or #[cfg(test)] modules') + ' under cargo test',
        );
      }
      if (['bash', 'sh', 'zsh', 'pwsh', 'powershell'].includes(name)) {
        const pos = args.filter(a => !a.startsWith('-'));
        if (args.some(a => /^-(?:c|Command)$/i.test(a)) || !pos.length) return unknown(name + ' with inline commands');
        const file = within(cwd, pos[0]);
        if (file === null || !(await exists(file, false))) return unknown('cannot find ' + pos[0]);
        return tests.includes(file) ? add(t => t === file, null) : unknown(file + ' selects its own tests');
      }
      const local = within(cwd, words[0]);
      if (local !== null && /^\.\.?\//.test(words[0].replaceAll('\\', '/')) && (await exists(local, false)))
        return unknown(local + ' selects its own tests');
      return unknown('cannot read what ' + words.slice(0, 2).join(' ') + ' runs');
    };
    const cwd = entry.cwd ?? '';
    const before = [specs.length, locations.length];
    const scripts = (entry.scripts ?? []).map(segments);
    if (scripts.includes(null)) {
      unknown('shell control flow or working-directory changes');
      continue;
    }
    await segment(entry.command ?? [], cwd);
    for (const commands of scripts) for (const command of commands) await segment(command, cwd);
    if (narrowed) [specs.length, locations.length] = before;
  }
  const run = new Set(tests.filter(t => specs.some(m => m(t))));
  return {
    run,
    opaque: [...new Set(opaque)].slice(0, 6),
    unknownTests: unread.length > 0,
    unread: [...new Set(unread)].slice(0, 6),
    locations: [...new Set(locations)].slice(0, 6),
    checks: required.map(e => e.id),
  };
}
// Relative Python imports bind to the test's package, never to a matching filename in another package.
export function pythonModules(text, path) {
  const absolute = new Set(),
    relative = new Set(),
    directory = path.split('/').slice(0, -1);
  for (const [, from, names] of text.matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+\(?([^)\n]+)/gm)) {
    const levels = /^\.+/.exec(from)?.[0].length ?? 0;
    if (levels > directory.length) continue;
    const module = from.slice(levels),
      scope = levels ? relative : absolute;
    const parent = levels ? directory.slice(0, directory.length - levels + 1) : [];
    const base = [...parent, module].filter(Boolean).join('.');
    if (module) scope.add(base);
    for (const item of names.split(',')) {
      const name = item.trim().split(/\s+/)[0];
      if (/^\w+$/.test(name)) scope.add(base ? base + '.' + name : name);
    }
  }
  for (const [, names] of text.matchAll(/^[ \t]*import[ \t]+([\w., \t]+)$/gm))
    for (const item of names.split(',')) {
      const name = item.trim().split(/\s+/)[0];
      if (/^[\w.]+$/.test(name)) absolute.add(name);
    }
  return { absolute, relative };
}
