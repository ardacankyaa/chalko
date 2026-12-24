// What the configuration of a test runner says about which files it runs. A setting that selects tests is read only when it is
// written out; one that is computed, imported or unknown leaves the selection unknown. Settings that select nothing may hold
// anything: a plugin call in a Vite config says nothing about its test files.
import { withoutComments } from './test-text.mjs';

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Glob → RegExp over repository paths: `**\/` any directories, `**` anything, `*` and `?` within a segment, `{a,b}`
 * alternatives, `[jt]` one of these characters, and `?(x)`, `+(a|b)`, `*(x)` and `@(a|b)` as in Jest's default patterns. */
export function globRegex(glob) {
  const read = text => {
    let out = '',
      i = 0;
    while (i < text.length) {
      const group = /^([?+*@])\(([^()]*)\)/.exec(text.slice(i)),
        letters = /^\[[\w-]+\]/.exec(text.slice(i));
      if (group) {
        out += '(?:' + group[2].split('|').map(read).join('|') + ')' + (group[1] === '@' ? '' : group[1]);
        i += group[0].length;
      } else if (letters) {
        out += letters[0];
        i += letters[0].length;
      } else if (text.startsWith('**/', i)) {
        out += '(?:.*/)?';
        i += 3;
      } else if (text.startsWith('**', i)) {
        out += '.*';
        i += 2;
      } else if (text[i] === '*') {
        out += '[^/]*';
        i++;
      } else if (text[i] === '?') {
        out += '[^/]';
        i++;
      } else if (text[i] === '{' && text.indexOf('}', i) > i) {
        const end = text.indexOf('}', i);
        out +=
          '(?:' +
          text
            .slice(i + 1, end)
            .split(',')
            .map(escape)
            .join('|') +
          ')';
        i = end + 1;
      } else out += escape(text[i++]);
    }
    return out;
  };
  return new RegExp('^' + read(glob) + '$');
}

/** Stands for a value that is not written out. */
const COMPUTED = Symbol('computed');
/** Stands for Vitest's own exclusions in a list: ...configDefaults.exclude */
const DEFAULTS = Symbol('defaults');

/** Reads literals from i on: JavaScript's, JSON's and those of TOML that look the same. Throws where the text is not one. */
function literals(text, i = 0) {
  const fail = () => {
    throw Error('Not a literal');
  };
  const space = () => {
    while (/\s/.test(text[i] ?? '')) i++;
  };
  const string = () => {
    const quote = text[i];
    const block = quote.repeat(3);
    if (text.startsWith(block, i)) {
      const end = text.indexOf(block, i + 3);
      if (end < 0) fail();
      const inner = text.slice(i + 3, end);
      i = end + 3;
      return inner.includes('\\') ? COMPUTED : inner;
    }
    let out = '',
      plain = true;
    for (i++; i < text.length; i++) {
      const char = text[i];
      if (char === quote) {
        i++;
        return plain ? out : COMPUTED;
      }
      if (char === '\n' && quote !== '`') fail();
      if (quote === '`' && char === '$' && text[i + 1] === '{') plain = false;
      if (char === '\\') {
        if (/[\w\n]/.test(text[++i] ?? '')) plain = false;
        out += text[i];
      } else out += char;
    }
    return fail();
  };
  // The rest of an expression, up to the comma or bracket that ends it.
  const skip = () => {
    for (let depth = 0; i < text.length;) {
      const char = text[i];
      if (depth === 0 && ',)]}'.includes(char)) return;
      if (char === '"' || char === "'" || char === '`') {
        string();
        continue;
      }
      if ('([{'.includes(char)) depth++;
      else if (')]}'.includes(char)) depth--;
      i++;
    }
  };
  const value = () => {
    space();
    /** @type {any} */
    let read = COMPUTED;
    if (/["'`]/.test(text[i] ?? '')) read = string();
    else if (text[i] === '{') read = object();
    else if (text[i] === '[') read = array();
    else {
      const word = /^(?:true|false|null|-?\d+(?:\.\d+)?)(?![\w$.])/.exec(text.slice(i, i + 40));
      if (word) {
        i += word[0].length;
        read = JSON.parse(word[0]);
      }
    }
    const end = i;
    space();
    if (i >= text.length || ',)]}'.includes(text[i])) return read;
    i = end;
    skip();
    return COMPUTED;
  };
  const object = () => {
    const out = Object.create(null);
    let computed = false;
    for (i++; ;) {
      space();
      if (text[i] === '}') {
        i++;
        return computed ? COMPUTED : out;
      }
      const name = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 200));
      /** @type {any} */
      let key = COMPUTED;
      if (name) {
        key = name[0];
        i += key.length;
      } else if (/["']/.test(text[i] ?? '')) key = string();
      space();
      let held = COMPUTED;
      if (typeof key === 'string' && text[i] === ':') {
        i++;
        held = value();
      } else {
        if (typeof key !== 'string' || !/[,}(]/.test(text[i] ?? '')) computed = true;
        skip();
      }
      if (typeof key !== 'string' || key in out) computed = true;
      else out[key] = held;
      if (text[i] === ',') i++;
      else if (text[i] !== '}') fail();
    }
  };
  const array = () => {
    const out = [];
    let computed = false;
    for (i++; ;) {
      space();
      if (text[i] === ']') {
        i++;
        return computed ? COMPUTED : out;
      }
      const defaults = /^\.\.\.configDefaults\.exclude(?=\s*[,\]])/.exec(text.slice(i, i + 80));
      if (defaults) {
        i += defaults[0].length;
        out.push(DEFAULTS);
      } else if (text.startsWith('...', i)) {
        computed = true;
        skip();
      } else out.push(value());
      space();
      if (text[i] === ',') i++;
      else if (text[i] !== ']') fail();
    }
  };
  return {
    object,
    // One value of a TOML key: it ends with its line, so nothing but the value may be on it.
    line() {
      const read = /["']/.test(text[i] ?? '') ? string() : text[i] === '[' ? array() : COMPUTED;
      if (read === COMPUTED) while (i < text.length && text[i] !== '\n') i++;
      while (/[ \t\r]/.test(text[i] ?? '')) i++;
      return i < text.length && text[i] !== '\n' ? fail() : read;
    },
    get at() {
      return i;
    },
  };
}

const IMPORTS_DEFINE = /\bdefineConfig\b[^;'"]*(?:\bfrom\s*|\brequire\s*\(\s*)(['"])(?:vitest\/config|vite)\1/;
/**
 * The object a config file exports, with what is not written out as COMPUTED, or null when the object itself is computed. The
 * object may be exported as it is, through defineConfig, or as a constant that nothing else in the file names.
 */
function exportedObject({ name, text }) {
  const code = withoutComments(text, name);
  try {
    if (name.endsWith('.json') || name.endsWith('.jsonc')) {
      const start = code.search(/\S/);
      const read = literals(code, start).object();
      return code[start] === '{' && read !== COMPUTED ? read : null;
    }
    const exports = [...code.matchAll(/(?:^|[\n;])\s*(?:export\s+default\b|module\.exports\s*=)\s*/g)];
    if (exports.length !== 1) return null;
    // What a CommonJS file exports can be changed after the object: module.exports.testMatch = [].
    if ((code.match(/(?<![\w$.])(?:module\.)?exports\b/g) ?? []).length > 1) return null;
    let at = exports[0].index + exports[0][0].length;
    const named = /^([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(code.slice(at))?.[1];
    if (named) {
      const uses = code.match(new RegExp('(?<![\\w$./-])' + escape(named) + '(?![\\w$])', 'g'));
      const declared = new RegExp('(?:^|[\\n;])\\s*const\\s+' + escape(named) + '\\s*(?::[^=\\n]+)?=\\s*').exec(code);
      if (!declared || uses?.length !== 2) return null;
      at = declared.index + declared[0].length;
    }
    const wrapper = /^defineConfig\s*\(\s*/.exec(code.slice(at));
    if (wrapper && !IMPORTS_DEFINE.test(code)) return null;
    at += wrapper?.[0].length ?? 0;
    if (code[at] !== '{') return null;
    const reader = literals(code, at);
    const read = reader.object();
    const after = code.slice(reader.at);
    const whole = wrapper
      ? /^\s*,?\s*\)\s*(?:;|$|\n)/
      : /^\s*(?:(?:satisfies|as)\s+[\w.]+\s*)?(?:;|$|\n\s*(?:export|module|const|function|import)\b)/;
    return read !== COMPUTED && whole.test(after) ? read : null;
  } catch {
    return null;
  }
}

const only = (object, keys) => Object.keys(object).every(key => keys.has(key));
const words = text => new Set(text.trim().split(/\s+/));
// Settings that select no test files. One that is not here, and is not read below, leaves the selection unknown.
const VITEST_HARMLESS =
  words(`environment environmentOptions globals testTimeout hookTimeout teardownTimeout passWithNoTests
  coverage setupFiles globalSetup reporters outputFile clearMocks mockReset restoreMocks unstubEnvs unstubGlobals pool
  poolOptions isolate fileParallelism maxConcurrency maxWorkers minWorkers retry bail css alias deps server snapshotFormat
  snapshotSerializers sequence silent printConsoleTrace logHeapUsage slowTestThreshold chaiConfig expect benchmark env
  allowOnly dangerouslyIgnoreUnhandledErrors onConsoleLog fakeTimers diff open ui update watch`);
const JEST_HARMLESS =
  words(`testEnvironment testEnvironmentOptions verbose transform transformIgnorePatterns collectCoverage
  collectCoverageFrom coverageDirectory coverageReporters coverageThreshold coverageProvider coveragePathIgnorePatterns
  clearMocks resetMocks restoreMocks resetModules automock moduleNameMapper moduleDirectories modulePaths setupFiles
  setupFilesAfterEnv globalSetup globalTeardown globals testTimeout slowTestThreshold injectGlobals maxWorkers maxConcurrency
  bail cache cacheDirectory extensionsToTreatAsEsm snapshotSerializers snapshotFormat errorOnDeprecated fakeTimers reporters
  watchPlugins watchPathIgnorePatterns prettierPath displayName workerIdleMemoryLimit randomize passWithNoTests`);

const GLOB = /^(?:[\w./*?-]|\{[\w.,-]+\}|\[[\w-]+\]|[?+*@]\([\w.*|-]*\))+$/;
/** Globs that name files, or null: a pattern without a file part may or may not mean what is below a folder. */
function plainGlobs(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const plain = value.every(
    glob =>
      typeof glob === 'string' &&
      glob.length <= 200 &&
      GLOB.test(glob) &&
      !glob.startsWith('/') &&
      !glob.split('/').includes('..') &&
      /[.*?]/.test(glob.split('/').at(-1)) &&
      !glob.split('/').some(segment => segment.includes('**') && segment !== '**'),
  );
  return plain ? value.map(glob => glob.replace(/^\.\//, '')) : null;
}

function vitestSelection(config) {
  const options = Object.hasOwn(config, 'test') ? config.test : Object.create(null);
  if ('root' in config || !options || options === COMPUTED || typeof options !== 'object') return null;
  const { include, exclude, ...rest } = options;
  if (!only(rest, VITEST_HARMLESS)) return null;
  const chosen = include === undefined ? null : plainGlobs(include);
  const left =
    exclude === undefined ? [] : Array.isArray(exclude) ? plainGlobs(exclude.filter(glob => glob !== DEFAULTS)) : null;
  if ((include !== undefined && !chosen) || !left) return null;
  return { include: chosen, exclude: left.map(globRegex) };
}

/** Jest matches testMatch and the ignore patterns with the absolute path, which starts at <rootDir>. */
function jestSelection(config) {
  const { testMatch, testPathIgnorePatterns, modulePathIgnorePatterns, roots, preset, moduleFileExtensions, ...rest } =
    config;
  if (!only(rest, JEST_HARMLESS)) return null;
  if (preset !== undefined && !(typeof preset === 'string' && /^ts-jest(?:\/presets\/[\w-]+)?$/.test(preset)))
    return null;
  let include = null;
  if (testMatch !== undefined) {
    if (!Array.isArray(testMatch) || !testMatch.length) return null;
    if (testMatch.some(glob => typeof glob !== 'string' || !/^(?:\*\*\/|<rootDir>\/)/.test(glob))) return null;
    include = plainGlobs(testMatch.map(glob => glob.replace(/^<rootDir>\//, '')));
    if (!include) return null;
  }
  const exclude = [];
  for (const list of [testPathIgnorePatterns, modulePathIgnorePatterns]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    for (const pattern of list) {
      if (typeof pattern !== 'string' || !/^(?:<rootDir>)?[\w./\\-]+$/.test(pattern)) return null;
      const ignored = new RegExp(pattern.replace('<rootDir>', '^'));
      exclude.push({ test: path => ignored.test('/' + path) });
    }
  }
  if (roots !== undefined) {
    if (!Array.isArray(roots) || !roots.every(at => typeof at === 'string' && /^<rootDir>(?:\/[\w.-]+)*\/?$/.test(at)))
      return null;
    const within = roots.map(at => at.replace(/^<rootDir>\/?/, '').replace(/\/$/, ''));
    exclude.push({ test: path => !within.some(at => !at || path.startsWith(at + '/')) });
  }
  if (moduleFileExtensions !== undefined) {
    if (!Array.isArray(moduleFileExtensions) || moduleFileExtensions.some(ext => typeof ext !== 'string')) return null;
    exclude.push({ test: path => !moduleFileExtensions.includes(path.split('.').at(-1)) });
  }
  return { include, exclude };
}

/**
 * Which files a Vitest or Jest config selects, relative to its folder: include as globs, or null for the runner's own patterns,
 * and exclude as tests of a path. Null when the config does not say it in plain values.
 * @param {'vitest' | 'jest'} runner
 * @param {{ name: string, text: string }} config
 * @returns {{ include: string[] | null, exclude: { test(path: string): boolean }[] } | null}
 */
export function configSelection(runner, config) {
  if (/workspace/i.test(config.name)) return null;
  const read = exportedObject(config);
  return read && (runner === 'vitest' ? vitestSelection(read) : jestSelection(read));
}

/** The value of a key of package.json as { name, text }, or null: a dependency of the same name is not the runner's config. */
export function packageConfig(text, key) {
  let value;
  try {
    value = JSON.parse(text ?? '{}')?.[key];
  } catch {
    return null;
  }
  return value === undefined ? null : { name: 'package.json', text: JSON.stringify(value) };
}

/** Flat YAML: keys at the line's start with a scalar or a list below. Anything else is null. */
function flatYaml(text) {
  const out = Object.create(null);
  const scalar = raw => {
    const read = /^(?:"([^"\\]*)"|'([^']*)'|([\w./*@-][^#:]*?))\s*$/.exec(raw);
    if (!read) return COMPUTED;
    const value = read[1] ?? read[2] ?? read[3];
    return read[3] === 'true' ? true : read[3] === 'false' ? false : value;
  };
  let key = null;
  for (const line of withoutComments(text, 'x.yml').split('\n')) {
    if (!line.trim() || line.trim() === '---') continue;
    const pair = /^([\w-]+):\s*(.*?)\s*$/.exec(line),
      item = /^\s*-\s+(.*?)\s*$/.exec(line);
    if (pair && !(pair[1] in out)) {
      key = pair[1];
      out[key] = pair[2] ? scalar(pair[2]) : [];
    } else if (item && Array.isArray(out[key])) out[key].push(scalar(item[1]));
    else return null;
  }
  return out;
}

const MOCHA_HARMLESS = words(`require import loader timeout reporter reporterOption reporterOptions reporter-option
  reporter-options ui slow color colors exit check-leaks checkLeaks bail parallel jobs retries full-trace fullTrace
  enable-source-maps node-option watch watch-files watch-ignore diff inline-diffs inlineDiffs global globals allow-uncaught
  async-only asyncOnly forbid-only forbidOnly forbid-pending forbidPending sort delay package`);
/**
 * What a Mocha config selects, or null when it does not say it in plain values.
 * @param {{ name: string, text: string }} config
 * @returns {{ spec: string[], recursive: boolean, extension: string[] | null } | null}
 */
export function mochaSelection(config) {
  const read = /\.ya?ml$/.test(config.name) ? flatYaml(config.text) : exportedObject(config);
  if (!read) return null;
  const { spec, recursive = false, extension, extensions, ...rest } = read;
  if (!only(rest, MOCHA_HARMLESS) || typeof recursive !== 'boolean') return null;
  const list = value => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
  const specs = list(spec),
    kinds = [...list(extension), ...list(extensions)];
  if (![...specs, ...kinds].every(value => typeof value === 'string' && GLOB.test(value))) return null;
  return { spec: specs, recursive, extension: kinds.length ? kinds.map(kind => kind.replace(/^\./, '')) : null };
}

const PYTEST_KEYS = ['addopts', 'testpaths', 'python_files', 'python_classes', 'python_functions', 'norecursedirs'];
const PYTEST_SELECTS = new RegExp('(?:^\\s*|[.{,]\\s*)["\']?(?:' + PYTEST_KEYS.join('|') + ')["\']?\\s*[=:]', 'im');
// Options that choose no tests and run none of them less: output, strictness, coverage, workers, order and time limits.
const PYTEST_HARMLESS =
  /^(?:-[vqslx]+|-r\w*|-W.+|--(?:verbose|quiet|exitfirst|showlocals|strict|strict-markers|strict-config|disable-warnings|no-header|no-summary|doctest-modules|cov|cov-append|cov-branch|no-cov|no-cov-on-fail|benchmark-disable|failed-first|ff|full-trace|disable-socket)|--(?:tb|color|capture|import-mode|show-capture|durations|durations-min|maxfail|junitxml|junit-xml|junit-prefix|log-level|log-cli-level|log-file|cov|cov-report|cov-config|cov-context|cov-fail-under|doctest-glob|doctest-continue-on-failure|dist|numprocesses|maxprocesses|timeout|timeout-method|asyncio-mode|verbosity)=.*|-n(?:\d+|auto|logical))$/;
// Plugins that collect no tests: without one of them the same tests run. Without unittest or python, fewer do.
const PYTEST_WITHOUT =
  /^no:(?:cacheprovider|randomly|warnings|logging|threadexception|unraisableexception|tmpdir|legacypath|doctest|pastebin|junitxml|faulthandler)$/;
/** pytest's options whose value can be the next word. */
export const PYTEST_TAKES =
  /^(?:-W|-n|-r|--(?:tb|color|capture|import-mode|show-capture|durations|durations-min|maxfail|junitxml|junit-xml|log-level|log-cli-level|cov-report|cov-config|cov-context|cov-fail-under|doctest-glob|dist|numprocesses|maxprocesses|timeout|asyncio-mode))$/;

/** The markers of an expression that only leaves tests out, such as "not slow and not network", or null for another one. */
export const markersLeftOut = expression =>
  /^not \w+(?: and not \w+)*$/.test(expression ?? '') ? expression.split(' and ').map(part => part.slice(4)) : null;

/** The options of a pytest section as strings or lists, or null when one cannot be read. */
function pytestSection(name, text) {
  const toml = name.endsWith('.toml');
  const code = toml ? withoutComments(text, name) : text.replace(/^[ \t]*[#;].*$/gm, '');
  const title =
    name === 'pyproject.toml' ? 'tool\\.pytest(?:\\.ini_options)?' : name === 'setup.cfg' ? 'tool:pytest' : 'pytest';
  const heads = [...code.matchAll(new RegExp('^\\[' + title + '\\][ \\t]*\\r?$', 'gm'))];
  const [head] = heads;
  const start = head ? head.index + head[0].length : 0;
  const next = head ? code.slice(start).search(/^\[/m) : 0;
  const end = next < 0 ? code.length : start + next;
  const body = head ? code.slice(start, end) : '';
  // Options written outside the section, as in tool.pytest.ini_options.addopts = "…", or in two of them.
  if (heads.length > 1 || PYTEST_SELECTS.test(head ? code.slice(0, head.index) + '\n' + code.slice(end) : code))
    return null;
  if (!head) return { section: /^\.?pytest\./.test(name), options: {} };
  const options = Object.create(null);
  if (toml) {
    // [tool.pytest] holds either pytest's own keys or the older ini_options as dotted ones; pytest refuses both at once.
    const dotted = /^\[tool\.pytest\]\s*ini_options\./.test(head[0] + body);
    const key = dotted ? /^\s*ini_options\.([\w-]+)[ \t]*=[ \t]*/ : /^\s*(?:([\w-]+)|"([\w-]+)")[ \t]*=[ \t]*/;
    for (let at = 0; at < body.length;) {
      const pair = key.exec(body.slice(at));
      if (!pair) {
        if (body.slice(at).trim()) return null;
        break;
      }
      try {
        const reader = literals(body, at + pair[0].length);
        options[pair[1] ?? pair[2]] = reader.line();
        at = reader.at;
      } catch {
        return null;
      }
    }
  } else {
    let key = null;
    for (const line of body.split(/\r?\n/)) {
      const pair = /^([\w-]+)\s*[=:]\s*(.*)$/.exec(line);
      if (pair) options[(key = pair[1])] = pair[2];
      else if (/^\s+\S/.test(line) && key) options[key] += '\n' + line.trim();
      else if (line.trim()) return null;
    }
  }
  return { section: true, options };
}

/** The words of an option, or null: a list as it is, and a string split as a shell would. */
function optionWords(value) {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.every(word => typeof word === 'string') ? value : null;
  if (typeof value !== 'string' || value.includes('\\')) return null;
  const word = /(?:[^\s"']|"[^"]*"|'[^']*')+/g;
  return value.replace(word, '').trim() ? null : (value.match(word) ?? []).map(part => part.replace(/["']/g, ''));
}

/**
 * What a pytest config file selects: section says it holds pytest's settings at all, testpaths are folders and files relative to it,
 * files match a test file's name and skipped a folder's, without are the markers whose tests are left out and markers the ones the
 * file declares. Null when a setting that selects tests is not one Chalko reads.
 * @param {string} name the file's name, without its folder
 * @param {string} text
 * @returns {{ section: boolean, selects: boolean, testpaths: string[], files: RegExp | null, skipped: RegExp | null,
 *   without: string[], markers: string[] } | null}
 */
export function pytestSelection(name, text) {
  const read = pytestSection(name, text);
  if (!read) return null;
  const chosen = PYTEST_KEYS.map(key => optionWords(read.options[key]));
  if (chosen.includes(null)) return null;
  const [addopts, testpaths, files, classes, functions, skipped] = /** @type {string[][]} */ (chosen);
  const without = [];
  for (let i = 0; i < addopts.length; i++) {
    if (PYTEST_TAKES.test(addopts[i])) i++;
    else if (addopts[i] === '-p' && PYTEST_WITHOUT.test(addopts[i + 1] ?? '')) i++;
    else if (addopts[i] === '-m' && markersLeftOut(addopts[i + 1])) without.push(...markersLeftOut(addopts[++i]));
    else if (addopts[i] === '--cov' && /^[\w./]+$/.test(addopts[i + 1] ?? '')) i++;
    else if (!PYTEST_HARMLESS.test(addopts[i]) && !PYTEST_WITHOUT.test(addopts[i].replace(/^-p/, ''))) return null;
  }
  // The names a test gives a marker by are looked for in the modules it imports, which can lie elsewhere then.
  if (without.length && optionWords(read.options.pythonpath)?.every(path => /^(?:\.|src)$/.test(path)) !== true)
    return null;
  if (testpaths.some(path => !/^[\w.][\w./-]*$/.test(path) || path.split('/').includes('..'))) return null;
  // Names that leave out a test the default would run change what runs inside a file.
  if (classes.length && !classes.some(prefix => prefix === 'Test' || prefix === 'Test*')) return null;
  if (functions.length && !functions.some(prefix => prefix === 'test' || prefix === 'test*')) return null;
  if ([...files, ...skipped].some(pattern => !/^[\w.*?{}-]+$/.test(pattern))) return null;
  const named = patterns =>
    patterns.length
      ? new RegExp(
          '^(?:' + patterns.map(p => escape(p).replaceAll('\\*', '.*').replaceAll('\\?', '.')).join('|') + ')$',
        )
      : null;
  return {
    section: read.section,
    selects: chosen.some(list => list?.length),
    testpaths,
    files: named(files),
    skipped: named(skipped),
    without,
    markers: [read.options.markers ?? []]
      .flat()
      .flatMap(text => String(text).split('\n'))
      .map(line => line.split(/[:(]/)[0].trim()),
  };
}

// Coverage tools run the command after their own options. An option not listed here may take the next word, or change the folder.
const COVERAGE_TAKES = words(`--reporter -r --exclude -x --include -n --extension -e --lines --branches --functions
  --statements --temp-dir --temp-directory -t --report-dir --reports-dir -o --require -i --src --config -c --watermarks`);
const COVERAGE_FLAGS = words(`--check-coverage --all -a --silent -s --100 --clean --skip-full --skip-empty --per-file
  --omit-relative --exclude-after-remap --instrument --source-map --produce-source-map --show-process-tree --cache --eager
  --exclude-node-modules --allowExternal --merge-async`);
/** The command c8 or nyc runs: [] when it only reports, null when its options cannot be read. */
export function coveredCommand(args) {
  for (let i = 0; i < args.length; i++) {
    const option = args[i].split('=')[0];
    if (!option.startsWith('-'))
      return /^(?:report|check-coverage|merge|instrument)$/.test(option) ? [] : args.slice(i);
    if (args[i] === '--') return args.slice(i + 1);
    if (COVERAGE_TAKES.has(option)) i += args[i].includes('=') ? 0 : 1;
    else if (!COVERAGE_FLAGS.has(option) && !/^--no-/.test(option)) return null;
  }
  return null;
}
