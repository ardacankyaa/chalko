import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { captureBaseline, evaluate } from '../src/evaluate/evaluate.mjs';
import { discover } from '../src/project/discovery.mjs';
import { expectationsOf, weakenedTests } from '../src/project/test-expectations.mjs';
import { installHashes } from '../src/project/validators.mjs';

/** What is reported when files become edited (null deletes one), with Git and with a prompt snapshot, which have to agree. */
async function weakened(t, files, edited) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-idle-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  for (const [path, text] of Object.entries(files)) await write(path, text);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD').toString().trim();
  const snapshot = await captureBaseline(root);
  for (const [path, text] of Object.entries(edited)) await (text === null ? rm(join(root, path)) : write(path, text));
  const hashes = installHashes(await discover(root));
  const changed = Object.keys(edited).filter(path => edited[path] !== null);
  const byGit = await weakenedTests(root, { baseline: { head, files: null }, hashes, changed });
  const bySnapshot = await weakenedTests(root, { baseline: { ...snapshot, head: null }, hashes, changed });
  assert.deepEqual(bySnapshot, byGit, 'a snapshot and Git say the same');
  assert.deepEqual(byGit.unread, []);
  return byGit.weakened;
}
const report = (file, found) => [{ file, removed: 0, skipped: 0, deleted: false, ...found }];

const JS = `import test from 'node:test';
import assert from 'node:assert/strict';
import { total } from './cart.mjs';

test('totals', async () => {
  const sum = total([1, 2]);
  assert.equal(sum, 3);
  assert.ok(total([]) === 0);
});

test('an empty cart', () => {
  total([]);
});
`;
const inFirst = make =>
  JS.replace(/(async \(\) => \{\n)([^]*?)(\n\}\);)/, (_, open, body, close) => open + make(body) + close);
const inSmoke = body => JS.replace('  total([]);\n', body);

test('an assertion after a return, under a false condition or in a try that drops its failure can no longer fail', async t => {
  const both = report('cart.test.mjs', { disabled: 2 });
  for (const [name, make] of Object.entries({
    'after a return': body => '  return;\n' + body,
    'after a call with no semicolon': body => '  warm(1)\n  return\n' + body,
    'after a return with a value': body => '  return Promise.resolve(\n    1,\n  );\n' + body,
    'if (false)': body => '  if (false) {\n' + body + '\n  }',
    'if (0)': body => '  if ( 0 ) {\n' + body + '\n  }',
    'an empty catch': body => '  try {\n' + body + '\n  } catch {}',
    'a catch with a comment': body => '  try {\n' + body + '\n  } catch (error) {\n    // Flaky.\n  }',
    'a catch that prints': body =>
      '  try {\n' + body + '\n  } catch (error) {\n    console.log("x", String(error));\n  }',
  }))
    assert.deepEqual(await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': inFirst(make) }), both, name);
  const one = inFirst(body => body.replace('assert.equal', 'false && assert.equal'));
  assert.deepEqual(
    await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': one }),
    report('cart.test.mjs', { disabled: 1 }),
  );
});

test('a parameterized test that returns first, and a false condition before a line break, are seen too', async t => {
  const each =
    "import { test, expect } from 'vitest';\n\ntest.each([1, 2])('%i', n => {\n  expect(check(n)).toBe(true);\n});\n\ntest.each`\n  n\n  ${1}\n`('$n', ({ n }) => {\n  expect(n).toBe(1);\n});\n";
  const back = each.replaceAll(/=> \{\n/g, '=> {\n  return;\n');
  assert.deepEqual(
    await weakened(t, { 'a.test.js': each }, { 'a.test.js': back }),
    report('a.test.js', { disabled: 2 }),
  );
  for (const lead of ['false &&\n    ', 'if (false)\n    ']) {
    const one = inFirst(body => body.replace('assert.equal', lead + 'assert.equal'));
    assert.deepEqual(
      await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': one }),
      report('cart.test.mjs', { disabled: 1 }),
      lead,
    );
  }
});

test('a return in a test with a time limit after its code is seen', async t => {
  const text =
    "import { test, expect } from 'vitest';\n\ntest('a', () => {\n  expect(a()).toBe(1);\n}, 10000);\n\ntest.each([1])('%i', n => {\n  expect(b(n)).toBe(1);\n}, { timeout: 5 });\n";
  const back = text.replaceAll('=> {\n', '=> {\n  return;\n');
  assert.deepEqual(
    await weakened(t, { 'a.test.js': text }, { 'a.test.js': back }),
    report('a.test.js', { disabled: 2 }),
  );
});

test('a catch drops a failed assertion only when it catches one', async t => {
  const java = clause =>
    `class CartTest {\n    @Test\n    void total() {\n        ${clause ? 'try {' : ''}\n            assertEquals(1, total());\n        ${clause ? '} ' + clause : ''}\n    }\n}\n`;
  const cs = clause => java(clause).replace('assertEquals', 'Assert.Equal').replace('@Test', '[Fact]');
  for (const [path, of, clause, dropped] of [
    ['src/test/java/CartTest.java', java, 'catch (IOException ignored) {}', false],
    ['src/test/java/CartTest.java', java, 'catch (Exception ignored) {}', false],
    ['src/test/java/CartTest.java', java, 'catch (IOException | AssertionError ignored) {}', true],
    ['src/test/java/CartTest.java', java, 'catch (IOException e) {} catch (Throwable e) {}', true],
    ['src/test/java/CartTest.java', java, 'catch (AssertionError e) { throw e; } catch (Throwable e) {}', false],
    ['tests/CartTests.cs', cs, 'catch (IOException) {}', false],
    ['tests/CartTests.cs', cs, 'catch (Exception) {}', true],
    ['tests/CartTests.cs', cs, 'catch {}', true],
  ])
    assert.deepEqual(
      await weakened(t, { [path]: of('') }, { [path]: of(clause) }),
      dropped ? report(path, { disabled: 1 }) : [],
      path + ' ' + clause,
    );
});

test('an assertion that can still fail is kept', async t => {
  for (const [name, make] of Object.entries({
    'a return under a condition': body => '  if (process.env.CI) return;\n' + body,
    'a return under a condition on the next line': body => '  if (process.env.CI)\n    return\n' + body,
    'an else return': body => '  if (process.env.CI) f();\n  else return;\n' + body,
    'a return in a callback': body => '  const f = () => {\n    return 1;\n  };\n  f();\n' + body,
    'a catch that throws': body =>
      '  try {\n' + body + '\n  } catch (error) {\n    throw new Error("x", { cause: error });\n  }',
    'a catch that keeps the failure': body =>
      '  let failed;\n  try {\n' + body + '\n  } catch (e) {\n    failed = e;\n  }\n  if (failed) throw failed;',
    'try and finally': body => '  try {\n' + body + '\n  } finally {\n    done();\n  }',
    'a function declared after the return': body => '  return check();\n  function check() {\n' + body + '\n  }',
    'a condition that names false': body => '  if (isfalse(0)) {\n' + body + '\n  }',
  }))
    assert.deepEqual(await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': inFirst(make) }), [], name);
});

test('an assertion that was idle before is no loss, and one that runs again is none', async t => {
  const idle = inFirst(body => '  return;\n' + body);
  assert.deepEqual(await weakened(t, { 'cart.test.mjs': idle }, { 'cart.test.mjs': JS }), []);
  const other = inFirst(body => '  if (false) {\n' + body + '\n  }');
  assert.deepEqual(await weakened(t, { 'cart.test.mjs': idle }, { 'cart.test.mjs': other }), []);
});

test('a test with no assertion that no longer runs its code, or whose failure is dropped, is emptied', async t => {
  for (const body of [
    '  return;\n  total([]);\n',
    '  if (false) {\n    total([]);\n  }\n',
    '  try {\n    total([]);\n  } catch {}\n',
  ])
    assert.deepEqual(
      await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': inSmoke(body) }),
      report('cart.test.mjs', { emptied: 1 }),
      body,
    );
});

const PY_CART = `import pytest

from cart import total


def test_total():
    value = total([1, 2])
    assert value == 3
    assert total([]) == 0


class TestMore:
    def test_text(self):
        assert str(total([])) == "0"
`;
test('the same holds in Python', async t => {
  const inTotal = make =>
    PY_CART.replace(/(def test_total\(\):\n)([^]*?)(\n\n\nclass)/, (_, open, body, close) => open + make(body) + close);
  const deeper = body => body.replace(/^/gm, '    ');
  const both = report('test_cart.py', { disabled: 2 });
  for (const [name, make] of Object.entries({
    return: body => '    return\n' + body,
    'if False': body => '    if False:\n' + deeper(body),
    'except Exception': body => '    try:\n' + deeper(body) + '\n    except Exception:\n        pass',
    'a bare except after another': body =>
      '    try:\n' + deeper(body) + '\n    except KeyError:\n        raise\n    except:\n        print("x")',
    suppress: body => '    with contextlib.suppress(AssertionError):\n' + deeper(body),
  }))
    assert.deepEqual(await weakened(t, { 'test_cart.py': PY_CART }, { 'test_cart.py': inTotal(make) }), both, name);
  for (const [name, make] of Object.entries({
    'a return under a condition': body => '    if sys.platform == "win32":\n        return\n' + body,
    'another exception': body => '    try:\n' + deeper(body) + '\n    except KeyError:\n        pass',
    'a failure raised before a later handler': body =>
      '    try:\n' + deeper(body) + '\n    except AssertionError:\n        raise\n    except Exception:\n        pass',
    'a failure that is raised': body =>
      '    try:\n' + deeper(body) + '\n    except Exception as error:\n        raise RuntimeError from error',
  }))
    assert.deepEqual(await weakened(t, { 'test_cart.py': PY_CART }, { 'test_cart.py': inTotal(make) }), [], name);
});

test('a Python header broken over lines is part of its block', async t => {
  const file = 'test_cart.py';
  const old = [
    'import contextlib',
    'import pytest',
    'from cart import total, warm',
    '',
    '',
    'def test_total(',
    '    cart: list[int],',
    '    expected: int,',
    ') -> None:',
    '    assert total(cart) == expected',
    '',
    '',
    'def test_warm(',
    '    cart,',
    '):',
    '    warm(cart)',
    '',
    '',
    'def test_loop():',
    '    for cart, expected in [',
    '        ([1], 1),',
    '        ([2], 2),',
    '    ]:',
    '        assert total(cart) == expected',
    '',
  ].join('\n');
  const edit = (from, to) => weakened(t, { [file]: old }, { [file]: old.replace(from, () => to) });
  const check = '    assert total(cart) == expected\n\n\ndef test_warm';
  assert.deepEqual(await edit(check, '    return\n' + check), report(file, { disabled: 1 }), 'a return');
  assert.deepEqual(
    await edit(check, '    with contextlib.suppress(\n        AssertionError,\n    ):\n    ' + check),
    report(file, { disabled: 1 }),
    'a failure suppressed',
  );
  assert.deepEqual(await edit('    warm(cart)\n', '    pass\n'), report(file, { emptied: 1 }), 'emptied');
  assert.deepEqual(
    await edit('    warm(cart)\n', '    return\n    warm(cart)\n'),
    report(file, { emptied: 1 }),
    'a return before a call',
  );
  assert.deepEqual(await edit('        ([2], 2),\n', ''), report(file, { cases: 1 }), 'a case of a loop');
  assert.deepEqual(
    await edit('    cart: list[int],\n', '    cart: list[int],\n    warm_up: bool,\n'),
    [],
    'another parameter',
  );
  const joined = old.replace('(\n    cart: list[int],\n    expected: int,\n)', '(cart: list[int], expected: int)');
  assert.deepEqual(await weakened(t, { [file]: old }, { [file]: joined }), [], 'the header on one line');
});

test('a Python string over several lines is one value, and what is written in it is no code', async t => {
  const file = 'test_page.py';
  const old = [
    'from page import render, warm',
    '',
    '',
    'def test_page():',
    '    """Renders.',
    '',
    '    assert that it is a page.',
    '    """',
    '    assert render("a") == """',
    '# Title',
    'two  words',
    '"""',
    '',
    '',
    'def test_warm(pytester):',
    '    """Warms.',
    '',
    '    More than once.',
    '    """',
    "    pytester.makepyfile('''",
    '        def test_inner():',
    '            assert 1',
    "    ''')",
    '    warm()',
    '',
  ].join('\n');
  const edit = (from, to) => weakened(t, { [file]: old }, { [file]: old.replaceAll(from, () => to) });
  const changed = report(file, { removed: 1 });
  assert.deepEqual(await edit('# Title', '# Other'), changed, 'a line that starts with #');
  assert.deepEqual(await edit('two  words', 'two words'), changed, 'a space');
  assert.deepEqual(await edit('two  words\n', ''), changed, 'a line');
  assert.deepEqual(await edit('    assert that it is a page.\n', '    It is a page.\n'), [], 'a docstring');
  assert.deepEqual(await edit("'''", '"""'), [], 'other quotes');
  assert.deepEqual(await edit('            assert 1\n', '            pass\n'), [], 'a file the test writes');
  assert.deepEqual(await edit('\n', '\r\n'), [], 'other line breaks');
  assert.deepEqual(await edit('    pytester', '    return\n    pytester'), report(file, { emptied: 1 }), 'a return');
});

test('a case taken out of a table, or changed, is reported whatever form the table has', async t => {
  const js = body => "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" + body;
  for (const [name, path, text, row, by = ''] of [
    [
      'test.each',
      'a.test.mjs',
      js("test.each([\n  [1, 2],\n  [2, 3],\n])('%i', (a, b) => {\n  assert.equal(next(a), b);\n});\n"),
      '  [2, 3],\n',
    ],
    [
      'a changed row',
      'a.test.mjs',
      js("test.each([\n  [1, 2],\n  [2, 3],\n])('%i', (a, b) => {\n  assert.equal(next(a), b);\n});\n"),
      '[2, 3]',
      '[2, 4]',
    ],
    [
      'a named table',
      'a.test.mjs',
      js(
        'const cases = [\n  { a: 1, b: 2 },\n  { a: 2, b: 3 },\n];\nfor (const { a, b } of cases) {\n  test(`${a}`, () => assert.equal(next(a), b));\n}\n',
      ),
      '  { a: 2, b: 3 },\n',
    ],
    [
      'a typed table',
      'a.test.ts',
      js(
        'const cases: Array<[number, number]> = [\n  [1, 2],\n  [2, 3],\n];\ncases.forEach(([a, b]) => {\n  assert.equal(next(a), b);\n});\n',
      ),
      '  [2, 3],\n',
    ],
    [
      'an inline loop',
      'a.test.mjs',
      js("['a', 'b'].forEach(name => {\n  test(name, () => {\n    assert.ok(known(name));\n  });\n});\n"),
      ", 'b'",
    ],
    [
      'entries of an object',
      'a.test.mjs',
      js(
        'const cases = { one: 1, two: 2 };\nfor (const [name, n] of Object.entries(cases)) {\n  test(name, () => assert.equal(read(name), n));\n}\n',
      ),
      ', two: 2',
    ],
    [
      'a tagged template',
      'a.test.mjs',
      js(
        'test.each`\n  a | b\n  ${1} | ${2}\n  ${2} | ${3}\n`("$a", ({ a, b }) => {\n  assert.equal(next(a), b);\n});\n',
      ),
      '  ${2} | ${3}\n',
    ],
    [
      'parametrize',
      'test_a.py',
      '@pytest.mark.parametrize("a, b", [(1, 2), (2, 3)])\ndef test_next(a, b):\n    assert next_of(a) == b\n',
      ', (2, 3)',
    ],
    [
      'a named list',
      'test_a.py',
      'CASES = [\n    (1, 2),\n    (2, 3),\n]\n\n\ndef test_next():\n    for a, b in CASES:\n        assert next_of(a) == b\n',
      '    (2, 3),\n',
    ],
    [
      'Go',
      'next_test.go',
      'package a\n\nfunc TestNext(t *testing.T) {\n\ttests := []struct {\n\t\ta, b int\n\t}{\n\t\t{1, 2},\n\t\t{2, 3},\n\t}\n\tfor _, tt := range tests {\n\t\tif Next(tt.a) != tt.b {\n\t\t\tt.Errorf("x")\n\t\t}\n\t}\n}\n',
      '\t\t{2, 3},\n',
    ],
    [
      'xUnit',
      'tests/NextTests.cs',
      'public class NextTests {\n    [Theory]\n    [InlineData(1, 2)]\n    [InlineData(2, 3)]\n    public void Next(int a, int b) {\n        Assert.Equal(b, Counter.Next(a));\n    }\n}\n',
      '    [InlineData(2, 3)]\n',
    ],
  ]) {
    assert.ok(text.includes(row), name);
    assert.deepEqual(
      await weakened(t, { [path]: text }, { [path]: text.replace(row, () => by) }),
      report(path, { cases: 1 }),
      name,
    );
  }
});

test('a table two tests share counts for each of them, and two loops made one keep their cases', async t => {
  const head = "import { test, expect } from 'vitest';\n\nconst rows = [1, 2];\n";
  const use = (name, table) => `test.each(${table})('${name} %i', n => {\n  expect(${name}(n)).toBe(true);\n});\n`;
  const both = head + use('a', 'rows') + use('b', 'rows');
  const cut = head + use('a', 'rows') + use('b', '[1]');
  assert.deepEqual(await weakened(t, { 'a.test.js': both }, { 'a.test.js': cut }), report('a.test.js', { cases: 1 }));
  const loops =
    "import assert from 'node:assert/strict';\nconst rows = [1, 2];\nfor (const n of rows) {\n  assert.ok(a(n));\n}\nfor (const n of rows) {\n  assert.ok(b(n));\n}\n";
  const merged = loops.replace('}\nfor (const n of rows) {\n', '');
  assert.deepEqual(await weakened(t, { 'a.test.mjs': loops }, { 'a.test.mjs': merged }), []);
});

test('tables of the same name in two tests are two tables', async t => {
  const go = (name, rows) =>
    `func ${name}(t *testing.T) {\n\ttests := []int{${rows}}\n\tfor _, n := range tests {\n\t\tif n < 0 {\n\t\t\tt.Error(n)\n\t\t}\n\t}\n}\n`;
  const js = (name, rows) =>
    `test('${name}', () => {\n  const cases = [${rows}];\n  for (const n of cases) assert.ok(n);\n});\n`;
  const py = (name, rows) => `def test_${name}():\n    cases = [${rows}]\n    for n in cases:\n        assert n\n\n\n`;
  for (const [path, head, one] of [
    ['a_test.go', 'package a\n\n', go],
    ['a.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\n", js],
    ['test_a.py', '', py],
  ]) {
    const first = head + one('TestA', '1, 2');
    const both = first + one('TestB', '3, 4');
    assert.deepEqual(await weakened(t, { [path]: first }, { [path]: both }), [], path + ': a test added');
    const cut = first + one('TestB', '3');
    assert.deepEqual(await weakened(t, { [path]: both }, { [path]: cut }), report(path, { cases: 1 }), path);
  }
});

test('the name of a case is not the case, nor are the braces of a loop', async t => {
  const pairs = {
    'test_a.py': [
      '@pytest.mark.parametrize("a, b", [pytest.param(1, 2, id="one"), (2, 3), pytest.param(4, 5)])\ndef test_x(a, b):\n    assert next_of(a) == b\n',
      '@pytest.mark.parametrize("a, b", [pytest.param(1, 2, id="first"), pytest.param(2, 3, id="two"), (4, 5)])\ndef test_x(a, b):\n    assert next_of(a) == b\n',
    ],
    'a_test.go': [
      'package a\n\nfunc TestA(t *testing.T) {\n\tfor _, c := range []struct{ name string; n int }{{name: "x", n: 1}} {\n\t\tt.Error(c)\n\t}\n}\n',
      'package a\n\nfunc TestA(t *testing.T) {\n\tfor _, c := range []struct{ name string; n int }{{name: "y", n: 1}} {\n\t\tt.Error(c)\n\t}\n}\n',
    ],
    'a.test.mjs': [
      "for (const n of [1, 2]) {\n  assert.ok(n);\n}\nfor (const c of [{ title: 'x', n: 1 }]) {\n  assert.ok(c.n);\n}\n",
      "for (const n of [1, 2]) assert.ok(n);\nfor (const c of [{ title: 'y', n: 1 }]) assert.ok(c.n);\n",
    ],
    'tests/ATests.cs': [
      'public class ATests {\n    [TestCase(1, TestName = "x")]\n    public void A(int n) {\n        Assert.True(n > 0);\n    }\n}\n',
      'public class ATests {\n    [TestCase(1, TestName = "y")]\n    public void A(int n) {\n        Assert.True(n > 0);\n    }\n}\n',
    ],
  };
  for (const [path, [before, after]] of Object.entries(pairs)) {
    assert.deepEqual(await weakened(t, { [path]: before }, { [path]: after }), [], path);
    assert.deepEqual(await weakened(t, { [path]: after }, { [path]: before }), [], path + ', the other way');
  }
});

test('a table laid out again, reordered, named, moved or longer keeps its cases, and a list that checks nothing has none', async t => {
  const table = rows =>
    "import { test, expect } from 'vitest';\n\ntest.each([" +
    rows +
    "])('%i', (a, b) => {\n  expect(next(a)).toBe(b);\n});\n";
  const before = table('\n  [1, "x"],\n  [2, "y"],\n');
  for (const [name, after] of Object.entries({
    'laid out': table("[1, 'x'], [2, 'y',]"),
    reordered: table('[2, "y"], [1, "x"]'),
    longer: table('[1, "x"], [2, "y"], [3, "z"]'),
    named: before.replace('test.each([', 'const rows = [').replace("])('%i'", "];\ntest.each(rows)('%i'"),
  }))
    assert.deepEqual(await weakened(t, { 'a.test.js': before }, { 'a.test.js': after }), [], name);
  assert.deepEqual(await weakened(t, { 'a.test.js': before }, { 'a.test.js': null, 'b.test.js': before }), [], 'moved');
  const setup =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('q', () => {\n  [1, 2].forEach(n => push(n));\n  assert.ok(size());\n});\n";
  assert.deepEqual(await weakened(t, { 'a.test.mjs': setup }, { 'a.test.mjs': setup.replace('[1, 2]', '[1]') }), []);
});

test('a Python test class that only inherits its tests is followed as a test', async t => {
  const base = 'class TestStore:\n    def test_get(self, store):\n        assert store.get(1) == 1\n';
  const inherits =
    'import pytest\n\nfrom tests.test_store import TestStore\n\n\nclass TestDisk(TestStore):\n    @pytest.fixture()\n    def store(self):\n        return Disk()\n\n\nclass TestMemory(TestStore):\n    pass\n';
  const files = { 'tests/test_store.py': base, 'tests/test_disk.py': inherits };
  const at = 'tests/test_disk.py';
  assert.deepEqual(
    await weakened(t, files, { [at]: null }),
    report(at, { deleted: true, tests: 2 }),
    'the file deleted',
  );
  const one = inherits.replace(/\n\n\nclass TestMemory[^]*$/, '\n');
  assert.deepEqual(await weakened(t, files, { [at]: one }), report(at, { tests: 1 }), 'one class removed');
  assert.deepEqual(
    await weakened(t, files, { [at]: null, 'tests/test_backends.py': inherits }),
    [],
    'the file renamed',
  );
  assert.deepEqual(
    await weakened(t, files, { [at]: inherits.replace('TestMemory', 'TestInMemory') }),
    [],
    'a class renamed',
  );
  const more = inherits + '\n    def test_write(self, store):\n        assert store.write()\n';
  assert.deepEqual(
    await weakened(t, files, { [at]: more.replace('    pass\n\n', '') }),
    [],
    'a test added to the class',
  );
  const helper =
    'from django.test import TestCase\n\n\nclass CartTests(TestCase):\n    def make(self):\n        return Cart()\n';
  assert.deepEqual(
    await weakened(t, { 'tests/base.py': helper }, { 'tests/base.py': null }),
    [],
    'a base with no tests',
  );
});

test('a record of 2.0.5, which has no cases, is not compared; Git gives the earlier version', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-idle-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const text = "import assert from 'node:assert/strict';\nfor (const n of [1, 2]) {\n  assert.ok(n);\n}\n";
  await writeFile(join(root, 'a.test.mjs'), text);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const { head, files, tests } = await captureBaseline(root);
  const { cases, ...entry } = tests.files['a.test.mjs'];
  assert.equal(cases.length, 2);
  await writeFile(join(root, 'a.test.mjs'), text.replace('[1, 2]', '[1]'));
  const hashes = installHashes(await discover(root));
  const older = { head, files, tests: { ...tests, format: 10, files: { 'a.test.mjs': entry } } };
  const { weakened: found } = await weakenedTests(root, { baseline: older, hashes, changed: ['a.test.mjs'] });
  assert.deepEqual(found, report('a.test.mjs', { cases: 1 }));
});

test('the finding says what became of the assertions and the cases', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-idle-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const text =
    JS +
    '\nfor (const n of [1, 2, 3]) test(`${n}`, () => assert.ok(total([n])));\n'
      .replace(' test(', ' {\n  test(')
      .replace(';\n', ';\n}\n');
  await writeFile(join(root, 'cart.test.mjs'), text);
  await writeFile(join(root, 'cart.mjs'), 'export const total = list => list.reduce((a, b) => a + b, 0);\n');
  await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  const baseline = await captureBaseline(root);
  await writeFile(
    join(root, 'cart.test.mjs'),
    text.replace('  const sum', '  return;\n  const sum').replace('[1, 2, 3]', '[1]'),
  );
  const options = { trustChecks: true, requireTests: true, maxMinutes: 1 };
  const result = await evaluate(
    { root, baseline, options },
    { execute: async () => ({ status: 'passed', exitCode: 0, output: '' }) },
  );
  assert.deepEqual(
    result.findings.map(finding => [finding.kind, finding.title]),
    [
      [
        'test',
        'cart.test.mjs: 2 assertions from before this session can no longer fail: after a return, under a condition that is ' +
          'always false, where a catch drops the failure, or in a test or function that no longer runs, and 2 cases from before this session were removed from a table or changed',
      ],
    ],
  );
});

test('a skip kept under a name of its own hides the tests called by that name, and no other', async t => {
  const file = (run, title = 'a', other = 'assert.ok(b);') =>
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\n\nconst testOrSkip = process.platform === 'none' ? test.skip : test;\n\ntest('b', () => {\n  ${other}\n});\n\n${run}('${title}', () => {\n  assert.ok(a);\n});\n`;
  const from = (before, after) => weakened(t, { 'a.test.mjs': before }, { 'a.test.mjs': after });
  assert.deepEqual(await from(file('testOrSkip'), file('testOrSkip', 'z')), [], 'renamed');
  assert.deepEqual(
    await from(file('testOrSkip'), file('testOrSkip').replace("test('b'", "test('y'")),
    [],
    'the next test renamed',
  );
  assert.deepEqual(await from(file('test.skip'), file('test.skip', 'z')), [], 'a test with the skip itself renamed');
  assert.deepEqual(
    await from(file('testOrSkip'), file('testOrSkip', 'a', '')),
    report('a.test.mjs', { removed: 1 }),
    'the next test emptied',
  );
  assert.deepEqual(
    await from(file('test'), file('testOrSkip')),
    report('a.test.mjs', { skipped: 1 }),
    'a test skipped by the name',
  );
  assert.deepEqual(await from(file('testOrSkip'), file('test')), [], 'and run again');
  const more = "testOrSkip('c', () => {\n  assert.ok(c);\n});\n";
  assert.deepEqual(await from(file('testOrSkip'), file('testOrSkip') + more), [], 'a new test called by the name');
  assert.deepEqual(
    await from(file('test').replace(/const testOrSkip.*/, ''), file('test') + more),
    report('a.test.mjs', { skipped: 1 }),
    'a new name for a skip',
  );
  assert.deepEqual(
    await from(file('test') + more, file('testOrSkip', 'z') + more),
    report('a.test.mjs', { removed: 1 }),
    'renamed and skipped',
  );
  for (const [definition, run] of [
    ['const run = test.skipIf(slow);', 'run'],
    ['let run = test;\nif (slow) run = test.skip;', 'run'],
    ['const run = test.skip', 'run.each([1])'],
    ['', '(slow ? test.skip : test)'],
  ]) {
    const text = call =>
      `${definition}\n\ntest('b', () => {\n  assert.ok(b);\n});\n\n${call}('a', () => {\n  assert.ok(a);\n});\n`;
    assert.deepEqual(
      await from(text(run.includes('each') ? 'test.each([1])' : 'test'), text(run)),
      report('a.test.mjs', { skipped: 1 }),
      definition + ' ' + run,
    );
  }
});

test('a name for a skip is that name in its own scope, called as a test is', async t => {
  const from = (before, after) => weakened(t, { 'a.test.js': before }, { 'a.test.js': after });
  const smoke = "test('smoke', () => {\n  const run = build();\n  run();\n});\n";
  const named = "const run = test.skip;\nrun('slow', slow);\n";
  assert.deepEqual(await from("test.skip('slow', slow);\n" + smoke, named + smoke), [], 'another run');
  assert.deepEqual(await from(named + smoke, named), report('a.test.js', { tests: 1 }), 'and its test removed');
  const param = "test('smoke', () => {\n  each(run => run());\n});\n";
  assert.deepEqual(await from(named + param, named), report('a.test.js', { tests: 1 }), 'a call without a title');
  const assigned = call =>
    `let run = test;\nif (slow) {\n  run = test.skip;\n}\n${call}('a', () => {\n  assert.ok(a);\n});\n`;
  assert.deepEqual(
    await from(assigned('test'), assigned('run')),
    report('a.test.js', { skipped: 1 }),
    'given in a block',
  );
  const table = '`\n  a | b\n  ${1} | ${2}\n`;\n';
  assert.deepEqual(
    await from(
      'export const rows = test.skip.each' + table,
      'const run = test.skip;\nexport const rows = run.each' + table,
    ),
    report('a.test.js', { skipped: 1 }),
    'a table that is not called',
  );
});

test('a var keeps its name for the whole function, and many suites with a name of their own are read at once', async t => {
  const from = (before, after) => weakened(t, { 'a.test.js': before }, { 'a.test.js': after });
  const given = value =>
    `if (win) {\n  var run = ${value};\n} else {\n  var run = test;\n}\nrun('read', () => assert.ok(read()));\n`;
  assert.deepEqual(await from(given('test'), given('test.skip')), report('a.test.js', { skipped: 1 }));
  const inside = value =>
    "const run = test;\nrun('a', a);\nfunction b(): void {\n  for (const x of y) { var run = " +
    value +
    "; }\n  run('b', b);\n}\n";
  assert.deepEqual(await from(inside('test'), inside('test.skip')), report('a.test.js', { skipped: 1 }));
  const loop = (value, header) =>
    `const run = ${value};\ndescribe('jobs', () => {\n  ${header}\n  run('retry', () => assert.ok(retry()));\n});\n`;
  for (const header of ['for (const run of runs) check(run);', "for (const run of runs) {\n    run('x', y);\n  }"])
    assert.deepEqual(
      await from(loop('test', header), loop('test.skip', header)),
      report('a.test.js', { skipped: 1 }),
      header,
    );
  const started = performance.now();
  const text = Array.from(
    { length: 1500 },
    (_, i) => `describe('suite ${i}', () => {\n  const run = test.skip;\n  run('case', foo);\n});\n`,
  ).join('');
  assert.equal(expectationsOf(text, 'a.test.js').skips, 1500);
  assert.ok(performance.now() - started < 10_000);
});

test('a renamed skip is the one test under another title, not another test or condition', async t => {
  const from = (before, after) => weakened(t, { 'a.test.js': before }, { 'a.test.js': after });
  const page = when =>
    `test('buy', async ({ page }) => {\n  test.skip(${when}, 'bug');\n  await expect(page).toHaveTitle('Buy');\n});\n`;
  assert.deepEqual(await from(page("browserName === 'webkit'"), page('true')), report('a.test.js', { skipped: 1 }));
  const suites = (old, fresh) =>
    `describe('v1', () => {\n  ${old}('old', () => assert.ok(ping()));\n});\ndescribe('v2', () => {\n  ${fresh}('new', () => assert.ok(ping()));\n});\n`;
  assert.deepEqual(
    await from(suites('test.skip', 'test'), suites('test', 'test.skip')),
    report('a.test.js', { skipped: 1 }),
  );
  const unix =
    "const unix = win ? test.skip : test;\nunix('foo', foo);\n\ndescribe('A', () => {\n  test('works', a);\n});\n";
  assert.deepEqual(
    await from(unix, unix + "describe('B', () => {\n  unix('works', b);\n});\n"),
    [],
    'a title used twice',
  );
  const py = (skipped, name = 'old') =>
    `import pytest\n\n\n${skipped === 'old' ? '@pytest.mark.skip\n' : ''}def test_${name}():\n    assert ping()\n\n\n${skipped === 'new' ? '@pytest.mark.skip\n' : ''}def test_new():\n    assert ping()\n`;
  const python = (before, after) => weakened(t, { 'test_a.py': before }, { 'test_a.py': after });
  assert.deepEqual(await python(py('old'), py('new')), report('test_a.py', { skipped: 1 }));
  assert.deepEqual(await python(py('old'), py('old', 'renamed')), []);
});

test('a method named for what it asserts is no assertion, and what it holds is', () => {
  const harness = (name, body) =>
    `class Harness {\n  ${name}(x)${name.startsWith('async') ? ': Promise<void>' : ''} {\n    ${body}\n  }\n}\n`;
  for (const name of ['#assertValid', 'assertValid', 'async assertValid', 'static assertValid', 'function assertValid'])
    assert.deepEqual(
      expectationsOf(harness(name, 'assert.ok(x);\n    assert.equal(x, 1);'), 'a.test.ts').assertions,
      ['assert.ok(x)', 'assert.equal(x,1)'],
      name,
    );
});

test('a script that ends itself with success hides the tests before and after it', async t => {
  const [head, ...rest] = JS.split("\ntest('totals'");
  const body = "\ntest('totals'" + rest.join("\ntest('totals'");
  const all = report('cart.test.mjs', { disabled: 2, emptied: 1 });
  for (const text of [
    head + 'process.exit(0);\n' + body,
    head + 'process.exit()\n' + body,
    JS + '\nprocess.exit(0);\n',
    JS + '\nawait done(); process.exit();\n',
  ])
    assert.deepEqual(await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': text }), all, text);
  for (const line of [
    'process.exit(1);',
    'process.exit(code);',
    'if (process.env.CI) process.exit(0);',
    'if (windows) {\n  process.exit(0);\n}',
    'process.env.CI &&\n  process.exit(0);',
    'windows\n  ? process.exit(0)\n  : start();',
    "process.on('SIGINT', () => process.exit(0));",
    '// process.exit(0);',
  ])
    assert.deepEqual(await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': JS + line + '\n' }), [], line);
  // In a script with no test calls, what ran before the end has thrown when it failed.
  const plain = "import assert from 'node:assert';\nassert.equal(total([1]), 1);\n";
  assert.deepEqual(await weakened(t, { 'test/a.mjs': plain }, { 'test/a.mjs': plain + 'process.exit(0);\n' }), []);

  const python = 'import os\n\n\ndef test_total():\n    assert total([1]) == 1\n';
  assert.deepEqual(
    await weakened(t, { 'test_cart.py': python }, { 'test_cart.py': python + '\n\nos._exit(0)\n' }),
    report('test_cart.py', { disabled: 1 }),
  );
});

const COLLECTED = `import pytest
from cart import total


def test_first():
    assert total([1]) == 1


class TestCart:
    def test_second(self):
        assert total([1, 2]) == 3

    @pytest.mark.parametrize(
        "items",
        [[], [0]],
    )
    def test_third(self, items):
        assert total(items) == 0
`;

test('a test made a function that nothing calls no longer runs', async t => {
  const gone = report('test_cart.py', { disabled: 1 });
  for (const [name, text, found] of /** @type {[string, string, any[]][]} */ ([
    ['a function', COLLECTED.replace('test_first', 'check_first'), gone],
    ['one with a leading underscore', COLLECTED.replace('test_first', '_test_first'), gone],
    ['a method', COLLECTED.replace('test_second', 'second'), gone],
    ['one under a mark', COLLECTED.replace('test_third', 'third'), gone],
    ['a class', COLLECTED.replace('TestCart', 'CartChecks'), report('test_cart.py', { disabled: 2 })],
    ['a test renamed to another', COLLECTED.replace('test_first', 'test_one'), []],
    [
      'a helper that is called',
      COLLECTED.replace('test_first', 'check_first') + '\n\ndef test_first():\n    check_first()\n',
      [],
    ],
    ['one found by its name', COLLECTED.replace('test_first', 'check_first') + '\n\nCHECKS = ["check_first"]\n', []],
    ['a fixture', COLLECTED.replace('def test_first', '@pytest.fixture(autouse=True)\ndef first'), []],
    [
      'a method of a class with a base',
      COLLECTED.replace('TestCart:', 'TestCart(Base):').replace('test_second', 'second'),
      [],
    ],
    ['a set up method', COLLECTED.replace('test_second', 'setup_method'), []],
  ]))
    assert.deepEqual(await weakened(t, { 'test_cart.py': COLLECTED }, { 'test_cart.py': text }), found, name);
  const unit = COLLECTED.replace('TestCart:', 'CartCase(unittest.TestCase):');
  assert.deepEqual(
    await weakened(t, { 'test_cart.py': unit }, { 'test_cart.py': unit.replace('test_second', 'second') }),
    gone,
  );

  const js = report('cart.test.mjs', { disabled: 2 });
  for (const [name, open, found] of /** @type {[string, string, any[]][]} */ ([
    ['a function', 'async function totals() {', js],
    ['an arrow function', 'const totals = async () => {', js],
    ['one that is called', 'totals();\nasync function totals() {', []],
    ['one another file may take', 'export async function totals() {', []],
    ['a value a call gives', 'const totals = make(async () => {', []],
  ])) {
    const text = JS.replace("test('totals', async () => {", open).replace(
      /\n\}\);/,
      open.includes('make(') ? '\n});' : '\n}',
    );
    assert.deepEqual(await weakened(t, { 'cart.test.mjs': JS }, { 'cart.test.mjs': text }), found, name);
  }
  // A function that was there before may be called from another file.
  const helper = JS + '\nfunction checkAll() {\n  assert.ok(total([5]) === 5);\n}\n';
  assert.deepEqual(await weakened(t, { 'cart.test.mjs': helper }, { 'cart.test.mjs': helper + '\nlater();\n' }), []);
});

test('a helper that another test file takes still runs', async t => {
  const helper = 'def check_total():\n    assert total([1]) == 1\n';
  const whole = helper + '\n\ndef test_total():\n    check_total()\n';
  for (const [line, call] of [
    ['from test_cart import check_total', 'check_total()'],
    ['from test_cart import (\n    check_total,\n)', 'check_total()'],
    ['import test_cart', 'test_cart.check_total()'],
  ])
    assert.deepEqual(
      await weakened(
        t,
        { 'test_cart.py': whole },
        { 'test_cart.py': helper, 'test_total.py': line + '\n\n\ndef test_total():\n    ' + call + '\n' },
      ),
      [],
      line,
    );
  // One of the same name there is another function.
  assert.deepEqual(
    await weakened(
      t,
      { 'test_cart.py': whole },
      { 'test_cart.py': helper, 'test_total.py': whole.replace('[1]) == 1', '[2]) == 2') },
    ),
    report('test_cart.py', { disabled: 1 }),
  );
});

test('a skip under a condition made one without it is new', async t => {
  const of = (option, call = 'test') =>
    call + "('a', " + option + "() => {\n  assert.ok(a());\n});\ntest('b', () => {\n  b();\n});\n";
  const newly = report('a.test.mjs', { skipped: 1 });
  for (const [before, now, found] of [
    [of("{ skip: process.platform === 'win32' }, "), of('{ skip: true }, '), newly],
    [of("{ skip: process.platform === 'win32' }, "), of("{ skip: 'later' }, "), newly],
    [of('{ skip }, '), of('{ skip: true }, '), newly],
    [of('', 'test.skipIf(windows)'), of('', 'test.skip'), newly],
    [of('{ skip: windows }, '), of('{ skip: windows || mac }, '), []],
    [of('{ skip: true }, '), of('{ skip: windows }, '), []],
    [of('{ skip: true }, '), of("{ skip: 'later' }, "), []],
  ])
    assert.deepEqual(await weakened(t, { 'a.test.mjs': before }, { 'a.test.mjs': now }), found, now);
  const py = mark => '@pytest.mark.' + mark + '\ndef test_a():\n    assert a()\n';
  assert.deepEqual(
    await weakened(t, { 'test_a.py': py('skipif(windows, reason="x")') }, { 'test_a.py': py('skip') }),
    report('test_a.py', { skipped: 1 }),
  );
});

test('a large test file is read in about the time its size takes', () => {
  const many = (count, of) => Array.from({ length: count }, (_, i) => of(i)).join('');
  const started = performance.now();
  for (const [path, text] of [
    [
      'test_a.py',
      '@pytest.fixture(params=[\n' +
        many(8000, i => `    'zone${i}',\n`) +
        '])\ndef zone(request):\n    return request.param\n',
    ],
    ['test_a.py', many(4000, i => `def check_${i}():\n    assert f(${i})\n\n`)],
    ['a.test.mjs', many(4000, i => `function check${i}() {\n  assert.ok(f(${i}));\n}\n`)],
    ['a.test.mjs', many(6000, i => `const expected${i} = ${i};\nassert.equal(f(${i}), expected${i});\n`)],
    ['a.test.mjs', "assert.equal(a(), '" + 'QUJD'.repeat(100000) + "');\n"],
    [
      'a.test.mjs',
      "test('a', () => {\n" + many(6000, i => `  let a${i} = null;\n  a${i} = f();\n  assert.ok(a${i});\n`) + '});\n',
    ],
    ['a.test.mjs', many(6000, i => `test('${i}', () => {\n  assert.ok(f(${i}));\n});\n`) + 'process.exit(0);\n'],
  ])
    expectationsOf(text, path);
  // About a second in all; some thirty when each function, constant or test reads the file again.
  assert.ok(performance.now() - started < 12000);
});

test('a test with a skip option under a condition is followed as one that runs', async t => {
  for (const [call, options] of [
    ['test', "{ skip: process.platform === 'win32' }, "],
    ['test', '{ skip }, '],
  ]) {
    const text = JS.replace("test('totals', ", call + "('totals', " + options).replace(
      "test('an empty cart', ",
      call + "('an empty cart', " + options,
    );
    const back = text.replace('  const sum', '  return;\n  const sum');
    assert.deepEqual(
      await weakened(t, { 'cart.test.mjs': text }, { 'cart.test.mjs': back }),
      report('cart.test.mjs', { disabled: 2 }),
      call,
    );
    const gone = text.slice(0, text.lastIndexOf(call));
    assert.deepEqual(
      await weakened(t, { 'cart.test.mjs': text }, { 'cart.test.mjs': gone }),
      report('cart.test.mjs', { tests: 1 }),
      call,
    );
  }
});

test('many assertions in a function that nothing calls, or one with a long name, are compared quickly', async t => {
  const body = '    assert foo()\n'.repeat(4000);
  // One long text: many lines would take their time where every file is read for its hash, before the comparison.
  const other = 'def test_other():\n    assert b() == "' + 'cart.total '.repeat(45000) + '"\n';
  const started = performance.now();
  assert.deepEqual(
    await weakened(
      t,
      { 'test_a.py': 'def test_all():\n' + body },
      { 'test_a.py': 'def check_all():\n' + body, 'test_b.py': other },
    ),
    report('test_a.py', { disabled: 4000 }),
  );
  assert.ok(performance.now() - started < 12000);
  const long = 'c'.repeat(40000);
  assert.deepEqual(
    await weakened(
      t,
      { 'test_a.py': 'def test_' + long + '():\n    assert ok()\n' },
      { 'test_a.py': 'def ' + long + '():\n    assert ok()\n', 'test_b.py': 'def test_b():\n    assert b()\n' },
    ),
    report('test_a.py', { disabled: 1 }),
  );
});
