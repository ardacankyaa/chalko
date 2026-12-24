import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regressionCoverage } from '../src/project/regression.mjs';
import { loadedThroughEntries } from '../src/project/module-graph.mjs';
import { validatorInventory } from '../src/project/validators.mjs';

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-graph-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async changed => {
    for (const [path, text] of Object.entries(changed)) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), typeof text === 'string' ? text : JSON.stringify(text));
    }
  };
  await write(files);
  return { root, write };
}

/** What the tests of a project load through entries, as sorted lists. */
async function loaded(t, files) {
  const { root } = await project(t, files);
  const names = Object.keys(files);
  const tests = names.filter(name => /test/.test(name) && !/package\.json|__init__|helper/.test(name));
  const found = await loadedThroughEntries(root, names, tests);
  return Object.fromEntries([...found.loaded].map(([test, modules]) => [test, [...modules].sort()]));
}

test('a test that imports a package by its entry loads what the entry loads', async t => {
  const lib = {
    'package.json': { name: 'shop', main: './index.js' },
    'index.js': "exports.Cart = require('./lib/cart').Cart;\n// require('./lib/unused')\n",
    'lib/cart.js': "const { total } = require('./total.js');\nconst fs = require('fs');\n",
    'lib/total.js': 'exports.total = () => 1;\n',
    'lib/unused.js': 'exports.unused = 1;\n',
    'lib/fs.js': 'exports.fs = 1;\n',
  };
  const all = ['index.js', 'lib/cart.js', 'lib/total.js'];
  for (const specifier of ['../', '..', '../index', '../index.js', 'shop'])
    assert.deepEqual(
      await loaded(t, { ...lib, 'test/a.test.js': `const shop = require('${specifier}');\n` }),
      { 'test/a.test.js': all },
      specifier,
    );
  assert.deepEqual(
    await loaded(t, {
      ...lib,
      'test/a.test.js': "const { Cart } = require('../lib/cart.js');\n",
      'test/b.test.js': "const { shop } = require('./helper-test.js');\n",
      'test/helper-test.js': "exports.shop = require('..');\n",
    }),
    { 'test/a.test.js': [], 'test/b.test.js': all },
    'a module that is no entry stands for itself alone',
  );
});

test('the entry is what package.json names, or the source of a build it names', async t => {
  const test = specifier => ({ 'test/a.test.ts': `import { a } from '${specifier}';\n` });
  const modules = { 'src/index.ts': "export * from './a.js';\n", 'src/a.ts': 'export const a = 1;\n' };
  for (const [name, manifest, files, specifier, expected] of [
    ['main', { main: 'queue.js' }, { 'queue.js': '', 'index.js': '' }, '../', ['queue.js']],
    ['no main', {}, { 'index.js': "require('./a')", 'a.js': '' }, '..', ['a.js', 'index.js']],
    ['a build', { exports: './dist/index.js' }, modules, '../src/index', ['src/a.ts', 'src/index.ts']],
    ['an application', { private: true }, modules, '../src/index', []],
    [
      'conditions',
      { exports: { '.': { types: './index.d.ts', default: './main.mjs' }, './b': { import: './lib/b.mjs' } } },
      { 'main.mjs': '', 'lib/b.mjs': "import './c.mjs';\n", 'lib/c.mjs': '' },
      '../lib/b.mjs',
      ['lib/b.mjs', 'lib/c.mjs'],
    ],
  ])
    assert.deepEqual(
      await loaded(t, { 'package.json': manifest, ...files, ...test(specifier) }),
      { 'test/a.test.ts': expected },
      name,
    );
  assert.deepEqual(
    await loaded(t, {
      'package.json': { private: true, workspaces: ['packages/*'] },
      'packages/core/package.json': { name: '@shop/core', exports: { '.': './src/main.ts', './tax': './src/tax.ts' } },
      'packages/core/src/main.ts': "export * from './total';\n",
      'packages/core/src/total.ts': '',
      'packages/core/src/tax.ts': '',
      'packages/app/test/a.test.ts': "import { total } from '@shop/core';\n",
      'packages/app/test/b.test.ts': "import { tax } from '@shop/core/tax';\n",
    }),
    {
      'packages/app/test/a.test.ts': ['packages/core/src/main.ts', 'packages/core/src/total.ts'],
      'packages/app/test/b.test.ts': ['packages/core/src/tax.ts'],
    },
    'workspaces',
  );
});

test('require and import take their own condition, and a folder its main', async t => {
  const files = {
    'package.json': {
      name: 'shop',
      main: 'main.js',
      exports: { types: './index.d.ts', import: './esm.mjs', require: { node: './cjs.cjs' }, default: './index.js' },
    },
    'index.js': '',
    'main.js': '',
    'cjs.cjs': '',
    'esm.mjs': "import './rates.js';\n",
    'rates.js': '',
  };
  for (const [text, expected] of [
    ["const shop = require('shop');", ['cjs.cjs']],
    ["import shop from 'shop';", ['esm.mjs', 'rates.js']],
    ["const shop = await import('shop');", ['esm.mjs', 'rates.js']],
    ["const shop = require('..');", ['main.js']],
    ["import '../esm.mjs';", ['esm.mjs', 'rates.js']],
  ])
    assert.deepEqual(
      await loaded(t, { ...files, 'test/a.test.mjs': text + '\n' }),
      { 'test/a.test.mjs': expected },
      text,
    );
});

test('an entry outside the project stands for its source, one in it for itself', async t => {
  const given = exports => ({ 'package.json': { name: 'shop', exports } });
  const files = {
    'index.js': '',
    'shop.cjs': '',
    'defaults.json': '{}',
    'test/a.test.js': "const shop = require('shop');\n",
  };
  for (const [exports, expected] of [
    [{ import: './shop.mjs', require: './defaults.json' }, []],
    [{ import: './dist/shop.mjs', require: './dist/shop.cjs' }, ['index.js']],
    [{ import: './shop.cjs', require: './dist/shop.cjs' }, ['shop.cjs']],
  ])
    assert.deepEqual(
      await loaded(t, { ...files, ...given(exports) }),
      { 'test/a.test.js': expected },
      JSON.stringify(exports),
    );
});

test('a module comes before a folder of its name', async t => {
  const files = { 'lib.js': '', 'lib/package.json': { main: './main.js' }, 'lib/main.js': '', 'test/a.test.js': '' };
  const { root, write } = await project(t, files);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const manifest = { root, files: Object.keys(files) };
  const request = path => `const shop = require('${path}');\ntest('a', () => shop.a());\n`;
  const covered = async changed => {
    await write({ ...files, ...changed });
    return (await regressionCoverage(root, { base: git('rev-parse', 'HEAD'), manifest })).covered;
  };
  const [module, main] = [{ 'lib.js': '1;' }, { 'lib/main.js': '1;' }];
  const [file, folder] = ['../lib', '../lib/'].map(path => ({ 'test/a.test.js': request(path) }));
  assert.deepEqual(await covered({ ...main, ...file }), [], 'the module stands there unchanged');
  assert.deepEqual(await covered({ ...main, ...folder }), ['lib/main.js'], 'the folder');
  assert.deepEqual(await covered({ ...module, ...folder }), [], 'not the module beside it');
  await write({ ...files, ...module, ...main, ...file });
  const result = await regressionCoverage(root, {
    base: git('rev-parse', 'HEAD'),
    manifest: { root, files: Object.keys(files) },
  });
  assert.deepEqual([result.covered, result.uncovered], [['lib.js'], ['lib/main.js']]);
});

test("a Python package's entry is its __init__.py", async t => {
  const files = {
    'src/shop/__init__.py': 'from ._cart import (\n    Cart,  # the cart\n    total,\n)\n',
    'src/shop/_cart.py': 'from shop import _tax\nfrom . import _names as n\nimport tables\nimport json\n',
    'src/shop/_tax.py': '',
    'src/shop/_names.py': '',
    'src/shop/other.py': 'from ._tax import RATE\n',
    'src/tables.py': '# from shop import other\nTEXT = """\nimport shop.other\n"""\n',
    'tools/json.py': '',
    'tests/__init__.py': 'import shop as lib\n',
  };
  const all = ['src/shop/__init__.py', 'src/shop/_cart.py', 'src/shop/_names.py', 'src/shop/_tax.py', 'src/tables.py'];
  const result = await loaded(t, {
    ...files,
    'tests/test_a.py': 'import shop\n',
    'tests/test_b.py': 'from . import lib\n',
    'tests/test_c.py': 'from shop import Cart\n',
    'tests/test_d.py': 'from shop import other\nimport shop.other\n',
    'tests/test_e.py': 'import json\n',
  });
  assert.deepEqual(result, {
    'tests/test_a.py': all,
    'tests/test_b.py': all,
    'tests/test_c.py': all,
    'tests/test_d.py': [],
    'tests/test_e.py': [],
  });
});

test('a changed module needs a new test that names it or loads it through the entry', async t => {
  const files = {
    'package.json': { name: 'shop', main: './index.js' },
    'index.js': "exports.total = require('./lib/total').total;\n",
    'lib/total.js': 'exports.total = list => list.length;\n',
    'lib/unused.js': 'exports.unused = 1;\n',
    'test/a.test.js':
      "const test = require('node:test');\nconst assert = require('node:assert');\nconst { total } = require('..');\n\ntest('a', () => {\n  assert.equal(total([]), 0);\n});\n",
  };
  const { root, write } = await project(t, files);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const coverage = () => regressionCoverage(root, { base, manifest: { root, files: Object.keys(files), checks: [] } });
  await write({
    'lib/total.js': 'exports.total = list => list.length + 1;\n',
    'lib/unused.js': 'exports.unused = 2;\n',
  });
  let result = await coverage();
  assert.deepEqual(result.uncovered, ['lib/total.js', 'lib/unused.js'], 'no test changed');
  const more = text => files['test/a.test.js'] + `\ntest('b', () => {\n  ${text}\n});\n`;
  await write({ 'test/a.test.js': more('assert.equal(total([1]), 2);') });
  result = await coverage();
  assert.deepEqual(result.notRun, ['lib/total.js'], 'no check runs the test');
  assert.deepEqual(result.uncovered, ['lib/unused.js'], 'the entry does not load it');
});

test('an index beside the main module is not what the folder stands for', async t => {
  const files = { 'package.json': { main: 'main.js' }, 'main.js': '', 'index.js': '', 'test/a.test.js': '' };
  const { root, write } = await project(t, files);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  await write({
    'main.js': '1;',
    'index.js': '1;',
    'test/a.test.js': "const shop = require('..');\ntest('a', () => shop.a());\n",
  });
  const result = await regressionCoverage(root, {
    base: git('rev-parse', 'HEAD'),
    manifest: { root, files: Object.keys(files) },
  });
  assert.deepEqual([result.covered, result.uncovered], [['main.js'], ['index.js']]);
});

test('a test whose new code names nothing is no evidence', async t => {
  const files = {
    'src/total.js': 'export const total = 1;\n',
    'test/a.test.js': "import { total } from '../src/total.js';\n\ntest('a', t => {\n  expect(total).toBe(1);\n});\n",
    'src/tax.py': 'RATE = 1\n',
    'tests/test_tax.py': 'from tax import RATE\n\n\nclass TestTax:\n    def test_a(self):\n        assert RATE == 1\n',
  };
  const { root, write } = await project(t, files);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await write({ 'src/total.js': 'export const total = 2;\n', 'src/tax.py': 'RATE = 2\n' });
  const counts = async (path, text) => {
    await write({ [path]: files[path] + text });
    const result = await regressionCoverage(root, { base });
    await write({ [path]: files[path] });
    return result.uncovered.length < 2;
  };
  const js = text => `\ntest('b', async t => {\n  ${text}\n});\n`;
  for (const text of [
    '',
    'assert.ok(true);',
    'expect(true).toBe(true);',
    'assert.strictEqual(1 + 1, 2);',
    't.pass();',
    't.assert.ok(1);',
  ])
    assert.equal(await counts('test/a.test.js', js(text)), false, text);
  for (const text of [
    'expect(total + 1).toBe(3);',
    'assert.ok(t.context.total);',
    'await run();',
    'expect(this.total).toBe(2);',
    'const rows = [1];',
  ])
    assert.equal(await counts('test/a.test.js', js(text)), true, text);
  for (const params of ['ctx', '{ page }', '{ page, context: { a } }, info', 'done'])
    assert.equal(await counts('test/a.test.js', `\ntest('b', async (${params}) => {});\n`), false, params);
  assert.equal(
    await counts('test/a.test.js', "\ntest('b', { timeout: 5 }, function (done) {});\n"),
    false,
    'a function',
  );
  assert.equal(await counts('test/a.test.js', "\ndescribe('b', suite => {});\n"), false, 'a suite');
  const quotes = "\ntest('b', function (done) {\n  get('/').expect('ETag', /^(?:W\\/)?\"[^\"]+\"$/, done)\n})\n";
  assert.equal(
    await counts('test/a.test.js', quotes + "test('c', () => {})\n"),
    true,
    'quotes in a regular expression',
  );
  assert.equal(
    await counts('test/a.test.js', "\ntest('b', () => {\n  expect(t('es')).toBe('hola');\n});\n"),
    true,
    'a function t',
  );
  assert.equal(await counts('test/a.test.js', "\ntest.each([[1, 2]])('%i', () => {});\n"), true, 'a table');
  const py = text => `\n    def test_b(self):\n        ${text}\n`;
  for (const text of ['pass', 'assert True', 'self.assertTrue(True)', 'assert 1 + 1 == 2'])
    assert.equal(await counts('tests/test_tax.py', py(text)), false, text);
  for (const text of [
    'assert RATE',
    'self.client.get("/")',
    'self.assertEqual(self.rate, 2)',
    'assert self.notes == 2',
    'self.notify()',
    'assert self.end == 1',
  ])
    assert.equal(await counts('tests/test_tax.py', py(text)), true, text);
  assert.equal(
    await counts('tests/test_tax.py', '\n    def test_b(self, client, rate=1):\n        pass\n'),
    false,
    'fixtures',
  );
});

test('importing a test library, or calling it by another name, is no evidence', async t => {
  const files = {
    'src/total.js': 'export const total = 1;\n',
    'test/a.test.js':
      "import { total } from '../src/total.js';\nimport a, { ok, equal as same } from 'node:assert/strict';\n" +
      "import * as chai from 'chai';\nconst { deepEqual: like } = require('assert').strict;\n\n" +
      "test('a', () => {\n  ok(total);\n});\n",
    'src/tax.py': 'RATE = 1\n',
    'tests/test_tax.py':
      'import unittest as u\nfrom unittest import (\n    TestCase,\n    mock,\n)\nfrom tax import RATE\n\n\n' +
      'def test_a():\n    assert RATE == 1\n',
  };
  const { root, write } = await project(t, files);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await write({ 'src/total.js': 'export const total = 2;\n', 'src/tax.py': 'RATE = 2\n' });
  const counts = async (path, text) => {
    await write({ [path]: text });
    const result = await regressionCoverage(root, { base });
    await write({ [path]: files[path] });
    return result.uncovered.length < 2;
  };
  const js = body => files['test/a.test.js'] + `\ntest('b', () => {\n  ${body}\n});\n`;
  for (const body of [
    "require('assert').ok(true);",
    "require('node:assert/strict').equal(1, 1);",
    'ok(true);',
    'a.equal(1, 1);',
    'same(1, 1);',
    'like([1], [1]);',
    'chai.expect(1).to.equal(1);',
  ])
    assert.equal(await counts('test/a.test.js', js(body)), false, body);
  for (const line of [
    "import { test, expect } from 'vitest';",
    "import {\n  mock,\n} from 'node:test';",
    "const check = require('node:assert');",
    "import type { Mock } from 'vitest';",
  ])
    assert.equal(await counts('test/a.test.js', line + '\n' + js('expect(true).toBe(true);')), false, line);
  for (const body of [
    'ok(total + 1);',
    "require('assert').ok(run());",
    'same(total, 2);',
    'result.ok(true);',
    'chai.expect(total).to.equal(2);',
    'const rows = [1];',
  ])
    assert.equal(await counts('test/a.test.js', js(body)), true, body);
  for (const line of ["import { ok as fine } from './check.js';", "const add = require('../src/add.js');"])
    assert.equal(await counts('test/a.test.js', line + '\n' + files['test/a.test.js']), true, line);

  const py = (body, line = '') => line + files['tests/test_tax.py'] + `\n\n${body}\n`;
  for (const [body, line] of [
    ['def test_b():\n    assert True', 'import pytest\n'],
    ['def test_b():\n    assert True', 'from unittest import IsolatedAsyncioTestCase\n'],
    ['class TestMore(TestCase):\n    def test_b(self):\n        self.assertTrue(True)'],
    ['class TestMore(u.TestCase):\n    def test_b(self):\n        assert True'],
    ['class TestMore:\n    def test_b(self):\n        assert True'],
  ])
    assert.equal(await counts('tests/test_tax.py', py(body, line)), false, line + body);
  for (const [body, line] of [
    ['def test_b():\n    assert True', 'import pytest, tax\n'],
    ['class TestMore(TaxCase):\n    def test_b(self):\n        assert True'],
    ['def test_b():\n    with mock.patch("tax.RATE", 3):\n        assert True'],
    ['@pytest.mark.parametrize("rate", [2])\ndef test_b(rate):\n    assert True', 'import pytest\n'],
  ])
    assert.equal(await counts('tests/test_tax.py', py(body, line)), true, line + body);
});

test('a test renamed is no evidence, and what its parameters default to is', async t => {
  const old = {
    'a.js': 'exports.x = 1;\n',
    'a.test.js': '',
    'a.py': 'def parse(x):\n    return x\n',
    'test_a.py': '',
  };
  const { root, write } = await project(t, old);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  const counts = async (path, before, after) => {
    await write({ ...old, [path]: before });
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
    const source = path.endsWith('.py') ? 'a.py' : 'a.js';
    await write({ [path]: after, [source]: old[source].replace('1', '2').replace('return x', 'return x + 1') });
    return (await regressionCoverage(root, { base: git('rev-parse', 'HEAD') })).covered.includes(source);
  };
  const js = (title, header, body = 'assert.ok(a.x)') =>
    `const a = require('./a');\ntest('${title}', ${header} ${body});\n`;
  for (const header of [
    '{ timeout: 1000 }, () =>',
    '({ page, x: { y } }) =>',
    '{ skip: false }, async ({ page } = {}, info: Info): Promise<void> =>',
  ])
    assert.equal(await counts('a.test.js', js('old', header), js('new', header)), false, header);
  assert.equal(await counts('a.test.js', js('a', '() =>'), js('a', '(x = a.y) =>')), true, 'a default that calls');
  const py = (header, body = 'assert result == 1') => `from a import parse\n\n\ndef ${header}:\n    ${body}\n`;
  assert.equal(
    await counts('test_a.py', py('test_a(result=parse("1"))'), py('test_a(result=parse(" 1 "))')),
    true,
    'an input',
  );
  const input = value => py(`test_a(x="${value}")`, 'assert parse(x) == 1');
  assert.equal(await counts('test_a.py', input('1'), input('$1')), true, 'a literal the test uses');
  assert.equal(
    await counts(
      'test_a.py',
      py('test_a()'),
      py('test_a()') + '\n\ndef test_b(client: Client, rate: int = 1, *, name="x") -> None:\n    pass\n',
    ),
    false,
    'no input',
  );
  const own = "const a = require('./a');\n";
  const text = own + "test('b', () => {\n  const { constructor } = a;\n  constructor.name.valueOf();\n});\n";
  assert.equal(await counts('a.test.js', own, text), true, 'a name every object has');
  const harness = "class Harness {\n  #a = require('./a');\n  get x() { return this.#a.x; }\n}\n";
  assert.equal(
    await counts('a.test.js', harness, harness + "test('x', () => assert.equal(new Harness().x, 2));\n"),
    true,
    'a private field',
  );
});

test('a benchmark and the settings of a test runner or linter need no test', async t => {
  const { root, write } = await project(t, { 'README.md': '' });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const files = [
    'src/a.bench.ts',
    'eslint.config.js',
    '.eslintrc.cjs',
    'packages/a/jest.config.ts',
    'vitest.config.mts',
  ];
  const behavior = ['src/bench.ts', 'src/eslint-rules.js', 'vite.config.ts'];
  for (const path of [...files, ...behavior]) await write({ [path]: 'export default 1;\n' });
  const manifest = { root, files: [...files, ...behavior], checks: [] };
  const result = await regressionCoverage(root, { base: git('rev-parse', 'HEAD'), manifest });
  assert.deepEqual(result.behavior, behavior);
  const { paths } = await validatorInventory(manifest);
  assert.deepEqual(paths.filter(path => files.includes(path)).sort(), files.slice(1).sort(), 'settings are validators');
});
