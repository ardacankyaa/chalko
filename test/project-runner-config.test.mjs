import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { globRegex } from '../src/project/runner-config.mjs';
import { testRuns } from '../src/project/test-runs.mjs';

/** The test files a command is known to run in a project of these files: a list, or the reason why that is unknown. */
async function runs(t, { files = {}, tests, scripts = [], command = ['npm', 'test'], cwd = '' }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-runner-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({ ...Object.fromEntries(tests.map(p => [p, ''])), ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const { run, opaque } = await testRuns(root, { entries: [{ id: 'test', command, cwd, files: [], scripts }], tests });
  return run.size || !opaque.length ? [...run].sort() : opaque.join('; ');
}

test('a dependency named jest or mocha is not the configuration of the runner', async t => {
  const pkg = JSON.stringify({ devDependencies: { jest: '^30.0.0', mocha: '^11.0.0' } });
  const tests = ['src/cart.test.js', 'src/test.js', 'test/cart.js'];
  const files = { 'package.json': pkg };
  assert.deepEqual(await runs(t, { files, tests, scripts: ['jest --env node -w 2'] }), [
    'src/cart.test.js',
    'src/test.js',
  ]);
  assert.deepEqual(await runs(t, { files, tests, scripts: ['mocha --reporter spec'] }), ['test/cart.js']);
  const set = JSON.stringify({ jest: { testMatch: ['<rootDir>/test/**/*.js'] }, mocha: { spec: 'src/*.test.js' } });
  assert.deepEqual(await runs(t, { files: { 'package.json': set }, tests, scripts: ['jest'] }), ['test/cart.js']);
  assert.deepEqual(await runs(t, { files: { 'package.json': set }, tests, scripts: ['mocha'] }), ['src/cart.test.js']);
  const regex = JSON.stringify({ jest: { testRegex: 'x' } });
  assert.match(
    String(await runs(t, { files: { 'package.json': regex }, tests, scripts: ['jest'] })),
    /jest patterns set in/,
  );
});

test('a runner config is read where it selects tests in plain values, whatever its other settings hold', async t => {
  const tests = ['src/a.test.ts', 'src/a.spec.tsx', 'src/old/b.test.ts', 'e2e/c.test.ts'];
  const inSource = ['src/a.spec.tsx', 'src/a.test.ts', 'src/old/b.test.ts'];
  const cases = [
    [
      'vitest run --reporter verbose',
      'vite.config.ts',
      "import { defineConfig } from 'vitest/config';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({\n  plugins: [react({ a: [1, 2] })],\n  build: { rollupOptions: { input: `x/${1}` } },\n  test: {\n    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],\n    setupFiles: ['./setup.ts'],\n    coverage: { include: ['src/**'], thresholds: { lines: 90 } },\n  },\n});\n",
      inSource,
    ],
    [
      'vitest run',
      'vitest.config.ts',
      "import { configDefaults, defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { globals: true, exclude: [...configDefaults.exclude, 'e2e/**'] } })\n",
      inSource,
    ],
    [
      'jest --env node',
      'jest.config.ts',
      "import type { Config } from 'jest';\n\nconst config: Config = {\n  preset: 'ts-jest',\n  moduleFileExtensions: ['ts', 'js'],\n  transform: { '^.+\\\\.ts$': 'ts-jest' },\n  testMatch: ['**/src/**/*.test.ts'],\n  coverageThreshold: { global: { lines: 100 } },\n};\n\nexport default config;\n",
      ['src/a.test.ts', 'src/old/b.test.ts'],
    ],
    [
      'jest',
      'jest.config.js',
      "/** @type {import('jest').Config} */\nmodule.exports = {\n  roots: ['<rootDir>/src'],\n  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/src/old/'],\n  moduleNameMapper: { ...require('./paths') },\n};\n",
      ['src/a.spec.tsx', 'src/a.test.ts'],
    ],
  ];
  for (const [script, name, text, expected] of cases)
    assert.deepEqual(await runs(t, { files: { [name]: text }, tests, scripts: [script] }), expected, name);
});

test('a runner config that may select tests in a way Chalko does not read stays unknown', async t => {
  const tests = ['src/a.test.ts'];
  const vitest = body => ['vitest run', 'vitest.config.ts', "import { defineConfig } from 'vitest/config';\n" + body];
  const jest = body => ['jest', 'jest.config.js', body];
  for (const [script, name, text] of [
    vitest('export default defineConfig({ root: "app", test: {} });'),
    vitest('export default defineConfig({ test: { projects: ["packages/*"] } });'),
    vitest('export default defineConfig({ test: { include: globs } });'),
    vitest('export default defineConfig({ test: { include: ["src/**/*.test.ts"].concat(more) } });'),
    vitest('export default defineConfig({ test: { ...shared, include: ["src/**/*.test.ts"] } });'),
    vitest('export default defineConfig({ ...shared });'),
    vitest('export default defineConfig(({ mode }) => ({ test: {} }));'),
    vitest('const config = { test: {} };\nconfig.test.include = [];\nexport default config;'),
    vitest('export default defineConfig({ test: { ["include"]: [] } });'),
    [
      'vitest run',
      'vitest.config.ts',
      'import { defineConfig } from "./own";\nexport default defineConfig({ test: {} });',
    ],
    jest('module.exports = { rootDir: "app" };'),
    jest('module.exports = { projects: ["a"] };'),
    jest('module.exports = { preset: "react-native" };'),
    jest('module.exports = { testMatch: ["src/**/*.test.ts"] };'),
    jest('module.exports = { testPathIgnorePatterns: ["(a|b)"] };'),
    jest('module.exports = { testMatch: ["**/*.test.ts"] };\nmodule.exports.testMatch = [];\nmodule.exports = other;'),
  ])
    assert.match(String(await runs(t, { files: { [name]: text }, tests, scripts: [script] })), /patterns set in/, text);
  for (const script of ['vitest run --changed', 'jest -f', 'jest cart', 'vitest run cart'])
    assert.match(String(await runs(t, { tests, scripts: [script] })), /with filters/, script);
});

test('mocha: its configuration gives the files, and one that filters leaves them unknown', async t => {
  const tests = ['test/a.js', 'test/deep/b.js', 'spec/c.ts'];
  const run = (name, text, script = 'mocha') =>
    runs(t, { files: name ? { [name]: text } : {}, tests, scripts: [script] });
  assert.deepEqual(await run('.mocharc.json', '{ "recursive": true, "timeout": 5000 } // slow'), [
    'test/a.js',
    'test/deep/b.js',
  ]);
  assert.deepEqual(await run('.mocharc.yml', '# Runs all\nrecursive: true\nrequire:\n  - ./setup.js\n'), [
    'test/a.js',
    'test/deep/b.js',
  ]);
  assert.deepEqual(await run('.mocharc.yml', "spec: 'spec/**/*.ts'\nextension:\n  - ts\n"), ['spec/c.ts']);
  assert.deepEqual(
    await run('.mocharc.cjs', "module.exports = { spec: ['spec'], extension: ['ts'], require: [x()] };"),
    ['spec/c.ts'],
  );
  assert.deepEqual(await run('', '', 'mocha spec --extension ts'), ['spec/c.ts']);
  for (const text of ['grep: fast\n', 'ignore: test/a.js\n', 'spec: &all test\n', 'a:\n  b: 1\n'])
    assert.match(String(await run('.mocharc.yml', text)), /mocha patterns set in \.mocharc\.yml/, text);
  assert.match(String(await run('.mocharc.json', '{"spec":"spec"}', 'mocha test')), /mocha patterns set in/);
  assert.match(String(await run('', '', 'mocha --ignore test/a.js')), /mocha with filters/);
});

test('the command behind a coverage tool or a path in node_modules is the one that runs tests', async t => {
  const tests = ['test/a.test.js', 'test/b.js'];
  const run = (script, files = {}) => runs(t, { files, tests, scripts: [script] });
  assert.deepEqual(await run('c8 --100 node --test'), tests);
  assert.deepEqual(await run('nyc --lines 100 --check-coverage --reporter=text tape test/b.js'), ['test/b.js']);
  assert.deepEqual(await run("nyc -- mocha 'test/*.test.js'"), ['test/a.test.js']);
  assert.match(String(await run('nyc --cwd app mocha')), /nyc with options/);
  assert.deepEqual(await run('nyc report'), [], 'a report runs nothing');
  const jest = { 'node_modules/jest/package.json': '{"bin":"./bin/jest.js"}', 'node_modules/jest/bin/jest.js': '' };
  assert.deepEqual(await run('node --experimental-vm-modules node_modules/jest/bin/jest.js --env node', jest), [
    'test/a.test.js',
  ]);
  assert.match(
    String(await run('node node_modules/jest/bin/other.js', { ...jest, 'node_modules/jest/bin/other.js': '' })),
    /selects its own tests/,
  );
});

test('tape runs the files it names, and AVA those of its own patterns', async t => {
  const tests = ['test.js', 'src/cart.test.js', 'test/a.js', 'test/helpers/b.js', 'test/_c.js', 'lib/d.js'];
  const run = (script, files = {}) => runs(t, { files, tests, scripts: [script] });
  assert.deepEqual(await run("tape -r ./setup.js 'test/*.js' lib/d.js"), ['lib/d.js', 'test/_c.js', 'test/a.js']);
  assert.match(String(await run('tape')), /without a test file/);
  assert.match(String(await run("tape -i .ignored 'test/*.js'")), /tape with filters/);
  const found = ['src/cart.test.js', 'test.js', 'test/a.js'];
  assert.deepEqual(await run('ava --timeout 10s --serial'), found);
  assert.deepEqual(
    await run('ava', { 'package.json': '{"ava":{"timeout":"1m"},"devDependencies":{"ava":"6"}}' }),
    found,
  );
  for (const [script, files] of [
    ['ava', { 'package.json': '{"ava":{"files":["lib/*.js"]}}' }],
    ['ava', { 'ava.config.js': 'export default {};' }],
    ['ava --match=cart', {}],
    ['ava test.js', {}],
  ])
    assert.match(String(await run(script, files)), /ava (?:patterns|with patterns)/, script);
});

test('pytest settings that select tests in plain values are followed', async t => {
  const tests = ['tests/test_a.py', 'tests/slow/test_b.py', 'other/test_c.py', 'tests/check_d.py'];
  const run = (name, text, command = ['pytest']) => runs(t, { files: { [name]: text }, tests, command });
  const inTests = ['tests/slow/test_b.py', 'tests/test_a.py'];
  const toml = body =>
    '[project]\nname = "x"\n\n[tool.pytest.ini_options]\n' + body + '\n[tool.coverage.run]\nbranch = true\n';
  for (const body of [
    'testpaths = ["tests"]\nfilterwarnings = [\n    "error",  # all\n    "ignore:x[0]:Y",\n]\n',
    'addopts = "-ra --strict-markers --cov=src --tb short"\ntestpaths = "tests"\nmarkers = [\'slow: takes long\']\n',
    'addopts = [\n  "--import-mode=importlib",\n  "-p", "no:cacheprovider",\n]\ntestpaths = [ "tests", "missing" ]\n',
    'addopts = """\n  --doctest-modules\n  -n auto\n"""\ntestpaths = ["tests"]\n',
  ])
    assert.deepEqual(await run('pyproject.toml', toml(body)), inTests, body);
  assert.deepEqual(await run('pyproject.toml', '[tool.pytest]\naddopts = ["-ra"]\ntestpaths = ["tests"]\n'), inTests);
  assert.deepEqual(
    await run(
      'setup.cfg',
      '[metadata]\nname = x\n\n[tool:pytest]\ntestpaths =\n    tests\naddopts = -q\n    --strict\n',
    ),
    inTests,
  );
  assert.deepEqual(
    await run('tox.ini', '[pytest]\ntestpaths = tests\nnorecursedirs = slow .*\n[testenv]\ncommands = pytest\n'),
    ['tests/test_a.py'],
  );
  assert.deepEqual(await run('pytest.ini', '[pytest]\npython_files = check_*.py\npython_functions = test\n'), [
    'tests/check_d.py',
  ]);
  assert.deepEqual(
    await run('pytest.ini', '[pytest]\ntestpaths = missing\n'),
    ['other/test_c.py', ...inTests],
    'as pytest does',
  );
  assert.deepEqual(
    await run('pytest.ini', '[pytest]\ntestpaths = tests\n', ['pytest', 'other']),
    ['other/test_c.py'],
    'a path given to pytest replaces testpaths',
  );
});

test('pytest settings that leave tests out, or that Chalko does not read, stay unknown', async t => {
  const tests = ['tests/test_a.py'];
  const run = files => runs(t, { files, tests, command: ['pytest'] });
  const ini = body => ({ 'pytest.ini': '[pytest]\n' + body });
  for (const files of [
    ini('addopts = -m "not slow"\n'),
    ini('addopts = -ra --lf\n'),
    ini('addopts = tests/test_b.py\n'),
    ini('addopts = -p no:python\n'),
    ini('testpaths = src/*/tests\n'),
    ini('testpaths = ../tests\n'),
    ini('python_functions = check_*\n'),
    ini('python_classes = Check\n'),
    ini('python_files = tests/*.py\n'),
    { 'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-k one"\n' },
    { 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = [ "tests" ] + more\n' },
    { 'pyproject.toml': '[tool.pytest]\nminversion = "9"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' },
    { 'tests/conftest.py': 'collect_ignore = ["test_a.py"]\n' },
  ])
    assert.match(String(await run(files)), /pytest execution or selection depends on/, JSON.stringify(files));
});

test('a glob reads character lists and the groups of Jest and Vitest defaults', () => {
  const jest = globRegex('**/?(*.)+(spec|test).[jt]s?(x)');
  for (const path of ['a.test.js', 'src/a.spec.tsx', 'src/test.ts']) assert.equal(jest.test(path), true, path);
  for (const path of ['a.tests.js', 'src/a.js', 'src/contest.ts']) assert.equal(jest.test(path), false, path);
  assert.equal(globRegex('src/@(a|b)/*.js').test('src/b/x.js'), true);
});

test('arguments passed on to a script can choose its tests, so the script alone does not say which run', async t => {
  const tests = ['a.test.js', 'b.test.js'];
  const run = (script, command) => runs(t, { tests, scripts: [script, 'node --test'], command });
  for (const script of ['pnpm run unit a.test.js', 'npm run unit -- a.test.js', 'yarn unit --test-name-pattern=x'])
    assert.match(String(await run(script)), /passes arguments/, script);
  assert.match(
    String(await runs(t, { tests, scripts: ['node --test'], command: ['npm', 'test', '--', 'a.test.js'] })),
    /passes arguments/,
  );
  assert.deepEqual(await run('npm run unit --silent -- --coverage'), tests);
});

test('a config changed after it is exported, and two Mocha configurations, stay unknown', async t => {
  const tests = ['test/a.test.js', 'test/b.test.js'];
  const jest = "module.exports = {};\nmodule.exports.testMatch = ['**/a.test.js'];\n";
  assert.match(
    String(await runs(t, { files: { 'jest.config.cjs': jest }, tests, scripts: ['jest'] })),
    /jest patterns set in/,
  );
  const files = { '.mocharc.json': '{"timeout":5000}', 'package.json': '{"mocha":{"spec":"test/a.test.js"}}' };
  assert.match(String(await runs(t, { files, tests, scripts: ['mocha'] })), /mocha patterns set in/);
});

test('an option is read in both spellings, and its value is not a path', async t => {
  const tests = ['integration/a.test.js', 'b.test.js'];
  for (const script of ['jest --test-path-ignore-patterns=integration', 'vitest run --test-name-pattern x'])
    assert.match(String(await runs(t, { tests, scripts: [script] })), /with filters/, script);
  assert.deepEqual(await runs(t, { tests, scripts: ['jest --max-workers 2'] }), ['b.test.js', 'integration/a.test.js']);
  const files = { 'pytest.ini': '[pytest]\ntestpaths = tests\n' };
  const python = ['tests/test_a.py', 'integration/test_b.py'];
  for (const command of [
    ['pytest', '--cov', '.'],
    ['pytest', '--timeout', '60', '-W', 'error', '--cov-config', 'x.cfg'],
  ])
    assert.deepEqual(await runs(t, { files, tests: python, command }), ['tests/test_a.py'], command.join(' '));
});

test('with two pytest settings, a test both of them select runs, and another one may', async t => {
  const tests = ['tests/test_a.py', 'other/test_b.py'];
  const pyproject = {
    'tests/data.txt': '',
    'pyproject.toml': '[tool.pytest]\naddopts = ["-ra"]\ntestpaths = ["tests"]\n',
  };
  const run = (files, only = tests) => runs(t, { files, tests: only, command: ['pytest'] });
  const tox = { 'tox.ini': '[tox]\nenv_list = py\n\n[pytest]\naddopts = --color=yes\n' };
  assert.deepEqual(await run({ ...pyproject, ...tox }, ['tests/test_a.py']), ['tests/test_a.py']);
  const both = /pytest execution or selection depends on pyproject.toml and tox.ini/;
  assert.deepEqual(await run({ ...pyproject, ...tox }), ['tests/test_a.py']);
  assert.match(String(await run({ ...pyproject, ...tox }, ['other/test_b.py'])), both, 'only tox.ini selects it');
  const empty = { ...pyproject, 'pytest.ini': '' };
  assert.match(String(await run(empty, ['other/test_b.py'])), /depends on pytest.ini and pyproject.toml/);
  const named = { 'tox.ini': '[pytest]\npython_files = check_*.py\n' };
  assert.match(String(await run({ ...pyproject, ...named }, ['tests/test_a.py'])), both);
  assert.deepEqual(await run({ ...pyproject, 'tox.ini': '[pytest]\ntestpaths = tests other\n' }, ['tests/test_a.py']), [
    'tests/test_a.py',
  ]);
  assert.match(
    String(await run({ ...pyproject, 'tox.ini': '[pytest]\naddopts = -k one\n' }, ['tests/test_a.py'])),
    /depends on tox.ini/,
  );
});

test('a path given to Jest or Vitest: the tests it names run, and the others are unknown', async t => {
  const tests = ['src/__tests__/cart.test.js', 'src/tax.test.js', 'e2e/cart.test.js'];
  const run = (script, more = {}) => runs(t, { tests, scripts: [script], ...more });
  const inSource = ['src/__tests__/cart.test.js', 'src/tax.test.js'];
  for (const script of [
    'jest src',
    'jest src/ --coverage',
    'jest --ci --coverage src',
    'jest src/tax src/__tests__',
    'vitest run src',
    'vitest src --reporter verbose',
  ])
    assert.deepEqual(await run(script), inSource, script);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-runner-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { opaque } = await testRuns(root, { entries: [{ id: 'test', command: ['jest', 'src'], cwd: '' }], tests });
  assert.match(
    opaque.join(),
    /jest with filters/,
    'e2e/cart.test.js may run: Jest reads the folders above the project too',
  );
  const files = { 'jest.config.js': "module.exports = { testMatch: ['**/__tests__/**/*.js'] };\n" };
  assert.deepEqual(await run('jest src', { files }), ['src/__tests__/cart.test.js']);
  for (const script of [
    'jest ./src',
    'jest "src|e2e"',
    'jest --projects src',
    'jest --filter=./only.js',
    'vitest related src/tax.js',
    'vitest bench src',
    'jest --coverageReporters text src',
    'jest src -t adds',
    'vitest run --coverage src',
    'vitest run src --project unit',
  ])
    assert.match(String(await run(script)), /with filters/, script);
});

test('pytest leaves out the tests of a marker: the files without it run, and one with it may not in full', async t => {
  const config = (addopts, markers = '"slow: takes long", "net"') => ({
    'pyproject.toml': '[tool.pytest.ini_options]\naddopts = ' + addopts + '\nmarkers = [' + markers + ']\n',
  });
  const plain = 'def test_a():\n    assert 1\n';
  const files = {
    'tests/test_a.py': plain,
    'tests/test_slow.py': 'import pytest\n\n@pytest.mark.slow\n' + plain,
    'tests/test_named.py': 'from .helpers import takes_long\n\n@takes_long\n' + plain,
    'tests/test_base.py': 'from .test_slow import Base\n\nclass TestIt(Base):\n    pass\n',
    'tests/test_sibling.py': 'from . import helpers as h\n\n@h.takes_long\n' + plain,
    'tests/test_far.py': 'import tests.deep.more\n\nT = tests.deep.more.takes_long\n\n@T\n' + plain,
    'tests/deep/more.py': 'from ..helpers import (\n    takes_long,\n)\n',
    'tests/helpers.py': 'import pytest\n\ntakes_long = pytest.mark.slow\n',
  };
  const tests = Object.keys(files).filter(path => /test_/.test(path));
  const run = (more, command = ['pytest']) => runs(t, { files: { ...files, ...more }, tests, command });
  const list = '["-ra", "-m", "not slow", "-p", "no:logging", "-p", "no:tmpdir"]';
  assert.deepEqual(await run(config(list)), ['tests/test_a.py']);
  assert.deepEqual(await run(config('\'-m "not net and not slow"\'')), ['tests/test_a.py']);
  assert.deepEqual(await run(config('"-m \'not net\'"')), tests.toSorted());
  assert.deepEqual(await run(config('"-ra"'), ['pytest', '-m', 'not slow']), ['tests/test_a.py']);
  const adds = 'def pytest_collection_modifyitems(items):\n    for item in items:\n        item.add_marker("slow")\n';
  for (const [why, more, command] of [
    ['only the marked tests run', config('"-m slow"')],
    ['a marker no setting declares can be one a plugin adds', config('"-m \'not hypothesis\'"')],
    ['an expression Chalko does not read', config('"-m \'not (slow or net)\'"')],
    ['a conftest.py can add markers', { ...config(list), 'conftest.py': adds }],
    ['modules can come from another folder', config(list + '\npythonpath = ["lib"]')],
    ['the marked tests alone, from the command', config('"-ra"'), ['pytest', '-m', 'slow']],
    ['the plugin that collects unittest classes', config('"-p no:unittest"')],
  ])
    assert.match(String(await run(more, command)), /pytest/, why);
});

test('a large package under test does not keep a test from being known to run without a marker', async t => {
  const names = Array.from({ length: 90 }, (_, i) => 'part' + i);
  const files = {
    'src/shop/__init__.py': names.map(name => 'from .' + name + ' import x as ' + name + '\n').join(''),
    ...Object.fromEntries(names.map(name => ['src/shop/' + name + '.py', 'x = lambda order: order.slow\n'])),
    'tests/test_a.py': 'from shop import part1\n\ndef test_a():\n    assert part1\n',
    'pytest.ini': '[pytest]\naddopts = -m "not slow"\nmarkers =\n    slow: takes long\n',
  };
  assert.deepEqual(await runs(t, { files, tests: ['tests/test_a.py'], command: ['pytest'] }), ['tests/test_a.py']);
});

test('pytest options written as dotted keys of tool.pytest are read', async t => {
  const tests = ['testing/test_a.py', 'other/test_b.py'];
  const run = text => runs(t, { files: { 'pyproject.toml': text }, tests, command: ['pytest'] });
  assert.deepEqual(await run('[tool.pytest]\nini_options.testpaths = "testing"\n'), ['testing/test_a.py']);
  for (const text of [
    '[tool.pytest]\nini_options.addopts = "-k one"\n',
    '[tool.pytest]\nini_options.testpaths = "testing"\ntestpaths = ["other"]\n',
    '[tool.pytest.ini_options]\nini_options.testpaths = "testing"\n',
  ])
    assert.match(String(await run(text)), /pytest execution or selection depends on/, text);
});
