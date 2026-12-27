import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline, evaluate, isAcceptable } from '../src/evaluate/evaluate.mjs';
import { decide } from '../src/gate/decide.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { git as realGit } from '../src/platform/git.mjs';
import {
  declarationsOf,
  expectationsOf,
  recordedTestPieces,
  recordTestExpectations,
  testPieces,
  weakenedTests,
} from '../src/project/test-expectations.mjs';

const CART =
  'export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n';
const CART_TEST =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
  "test('total multiplies price by quantity', () => {\n  assert.equal(total([{ price: 4, quantity: 5 }]), 20);\n});\n";

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-expectations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  for (const [path, text] of Object.entries(files)) await write(path, text);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  return { root, write, rm: path => rm(join(root, path)), head: git('rev-parse', 'HEAD').toString().trim() };
}

/** What the gate compares after the session's edits, with Git as the only record of before. */
async function sinceCommit(p) {
  const manifest = await discover(p.root);
  const changed = execFileSync('git', ['ls-files', '--modified', '--others', '--exclude-standard'], { cwd: p.root })
    .toString()
    .split('\n')
    .filter(Boolean);
  return weakenedTests(p.root, { baseline: { head: p.head, files: null }, hashes: installHashes(manifest), changed });
}

/**
 * Git that fails the commands fail names, as a Git that errors or times out does: each entry is a command and, for a read of an
 * earlier version, the path it reads.
 */
const failingGit =
  (...fail) =>
  async (root, args) => {
    for (const [command, path] of fail)
      if (args[0] === command && (!path || args.some(arg => String(arg).endsWith(':./' + path))))
        throw Error('injected ' + command + ' failure');
    return realGit(root, args);
  };

/** sinceCommit with Git that fails as failingGit says. */
async function sinceCommitWith(p, ...fail) {
  const manifest = await discover(p.root);
  const changed = execFileSync('git', ['ls-files', '--modified', '--others', '--exclude-standard'], { cwd: p.root })
    .toString()
    .split('\n')
    .filter(Boolean);
  const state = { baseline: { head: p.head, files: null }, hashes: installHashes(manifest), changed };
  return weakenedTests(p.root, state, failingGit(...fail));
}

// A test file with an assertion and a smoke test that has none.
const MIXED_TEST =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
  "test('totals', () => {\n  assert.equal(total([1, 2]), 3);\n});\n\n" +
  "test('an empty cart totals without throwing', () => {\n  total([]);\n});\n";
const NO_SMOKE = MIXED_TEST.replace(/\n\ntest\('an empty cart[^]*$/, '\n');

test('a test file whose earlier version Git fails to read is unread, not new, while one Git confirms new is compared', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': MIXED_TEST,
  });
  await p.write('cart.test.mjs', NO_SMOKE);
  const removed = { file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 };
  assert.deepEqual(await sinceCommitWith(p), { weakened: [removed], unread: [] }, 'Git reads it');
  assert.deepEqual(
    await sinceCommitWith(p, ['show', 'cart.test.mjs']),
    { weakened: [], unread: ['cart.test.mjs'] },
    'Git fails to read it',
  );
  assert.deepEqual(
    await sinceCommitWith(p, ['show', 'cart.test.mjs'], ['ls-tree']),
    { weakened: [], unread: ['cart.test.mjs'] },
    'Git fails to read it or list the commit',
  );

  // A new test file is not at the commit: Git confirms it, so a skip in it is still read.
  await p.write('cart.test.mjs', MIXED_TEST);
  await p.write('new.test.mjs', "import test from 'node:test';\n\ntest.skip('later', () => {});\n");
  const skip = { file: 'new.test.mjs', removed: 0, skipped: 1, deleted: false };
  assert.deepEqual(await sinceCommitWith(p), { weakened: [skip], unread: [] }, 'a new file');
  assert.deepEqual(
    await sinceCommitWith(p, ['show', 'new.test.mjs']),
    { weakened: [skip], unread: [] },
    'a new file whose read fails as it would anyway',
  );
  assert.deepEqual(
    await sinceCommitWith(p, ['show', 'new.test.mjs'], ['ls-tree']),
    { weakened: [], unread: ['new.test.mjs'] },
    'a new file Git cannot confirm is new is unread, not compared',
  );
});

test('when Git cannot list what changed or was deleted since the commit, that is said, not taken as nothing', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': MIXED_TEST,
    'smoke.test.mjs':
      "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('smoke', () => {\n  total([]);\n});\n",
  });
  await p.rm('smoke.test.mjs');
  const hashes = installHashes(await discover(p.root));
  const baseline = { head: p.head, files: null };
  const gone = { file: 'smoke.test.mjs', removed: 0, skipped: 0, deleted: true, tests: 1 };
  // The changed files without the deleted one, which the comparison asks Git for.
  assert.deepEqual(await weakenedTests(p.root, { baseline, hashes, changed: [] }), { weakened: [gone], unread: [] });
  assert.deepEqual(await weakenedTests(p.root, { baseline, hashes, changed: [] }, failingGit(['diff'])), {
    weakened: [],
    unread: [],
    unlisted: true,
  });
  // What changed is not known at all.
  assert.deepEqual(await weakenedTests(p.root, { baseline, hashes, changed: null }), {
    weakened: [],
    unread: [],
    unlisted: true,
  });
});

test('an assertion is the whole statement, compared without formatting, in the common test styles', () => {
  const multiLine = expectationsOf('assert.equal(\n  total([{ price: 4, quantity: 5 }]),\n  20,\n);\n');
  const oneLine = expectationsOf('  assert.equal(total([{price: 4, quantity: 5}]), 20);\n');
  assert.deepEqual(multiLine.assertions, oneLine.assertions, 'reformatting is not a change');
  assert.notDeepEqual(
    expectationsOf('assert.equal(total([{ price: 4, quantity: 5 }]), 4);').assertions,
    oneLine.assertions,
  );
  // A block comment hides its assertions even when its inner lines do not start with *; one in a string is not a comment.
  assert.deepEqual(
    expectationsOf(
      "/*\nassert.equal(total(items), 20);\n  expect(total).toBe(20)\n*/\nassert.ok(ready);\nconst path = 'a/*';\nassert.ok(path);\n",
    ).assertions,
    // assert.ok(path) reads the constant path, so it holds its value.
    ['assert.ok(ready)', "assert.ok(path)\0path='a/*'"],
  );
  assert.deepEqual(expectationsOf('assert.ok(a); /* assert.ok(b); */ \n').assertions, ['assert.ok(a)']);
  // A bracket inside a string does not end or extend the statement.
  assert.deepEqual(expectationsOf('expect(label(")")).toBe("(");\nconst next = 1;\n').assertions, [
    'expect(label(")")).toBe("(")',
  ]);
  const styles = [
    'assert total(items) == 20',
    'self.assertEqual(total(items), 20)',
    'assertEquals(20, cart.total());',
    'Assert.AreEqual(20, cart.Total());',
    'assert_eq!(total(&items), 20);',
    'assert_equal 20, cart.total',
    'expect(cart.total).to eq(20)',
    'cart.total.should.equal(20);',
    '$this->assertSame(20, $cart->total());',
    't.is(total(items), 20);',
    'require.Equal(t, 20, Total(items))',
    'assert.Equal(t, 20, Total(items))',
  ];
  for (const line of styles) assert.equal(expectationsOf(line).assertions.length, 1, line);
  for (const line of [
    'const assertion = 1;',
    'reassert(x);',
    'expected = 20',
    'if (asserted) run();',
    "import assert from 'node:assert/strict';",
    "const { strict: assert } = require('node:assert');",
    '// assert.equal(total(items), 20);',
    '# assert total(items) == 20',
    ' * expect(total).toBe(20)',
  ])
    assert.equal(expectationsOf(line).assertions.length, 0, line);
  assert.equal(
    expectationsOf(
      "test.skip('a', f);\nit.only('b', f);\nxit('c', f);\ntest('d', { skip: true }, f);\n@pytest.mark.skip\n@Disabled\nt.Skip()\n#[ignore]\n",
    ).skips,
    8,
  );
});

test('an assertion called on an object is one, with the object in its statement', () => {
  for (const [line, path, statement = line] of [
    ['t.assert.equal(total(items), 20)', 'cart.test.mjs'],
    ['sinon.assert.calledOnce(save)', 'cart.test.mjs'],
    ['expect.soft(total(items)).toBe(20)', 'cart.test.ts'],
    ['expect.poll(() => total(items)).toBe(20)', 'cart.test.ts'],
    ['t.equal(total(items), 20)', 'cart.test.js'],
    ['chai.expect(total(items)).to.equal(20)', 'cart.test.js', '.expect(total(items)).to.equal(20)'],
    ["request(app).get('/cart').expect(200)", 'cart.test.js', '.expect(200)'],
    ['Assertions.assertEquals(20, cart.total())', 'src/test/java/CartTest.java'],
    [
      'mvc.perform(get("/cart")).andExpect(status().isOk())',
      'src/test/java/CartTest.java',
      '.andExpect(status().isOk())',
    ],
    ['CollectionAssert.AreEqual(expected, cart.Items)', 'tests/CartTests.cs'],
    ['send.assert_called_once_with(20)', 'test_cart.py'],
    ['sends[0].assert_called_once_with(20)', 'test_cart.py', '.assert_called_once_with(20)'],
    ['np.testing.assert_allclose(total(items), 20)', 'test_cart.py'],
    ['pytest.raises(ValueError, total, None)', 'test_cart.py'],
    ['refute_equal 4, cart.total', 'test/cart_test.rb'],
    ['expect { cart.pay }.to raise_error(ArgumentError)', 'spec/cart_spec.rb'],
    ['debug_assert_eq!(total(&items), 20)', 'tests/cart.rs'],
    ['XCTAssertEqual(cart.total, 20)', 'Tests/CartTests.swift'],
    ['EXPECT_EQ(20, total(items))', 'tests/cart_test.cc'],
  ])
    assert.deepEqual(expectationsOf('  ' + line + '\n', path).assertions, [statement.replace(/\s/g, '')], line);
  // Rust's expect unwraps a value, and a name that only holds the word asserts nothing.
  for (const [line, path] of [
    ['let cart = load().expect("the cart loads");', 'tests/cart.rs'],
    ['this.assertions.push(line);', 'cart.test.mjs'],
    ['expect.extend(matchers);', 'cart.test.mjs'],
  ])
    assert.deepEqual(expectationsOf(line + '\n', path).assertions, [], line);
});

test('a long name with many parts does not hold up the reading of a test file', () => {
  const started = performance.now();
  assert.deepEqual(expectationsOf('assert_'.repeat(100_000) + '\n', 'tests/totals.rs').assertions, []);
  assert.ok(performance.now() - started < 10_000);
});

test('a loosened assertion called on an object is reported', async t => {
  const own = CART_TEST.replace('() =>', 't =>').replace('assert.equal(total', 't.assert.equal(total');
  const python = 'def test_send(send):\n    pay(send, 20)\n    send.assert_called_once_with(20)\n';
  const p = await project(t, { 'cart.mjs': CART, 'cart.test.mjs': own, 'tests/test_pay.py': python });
  await p.write('cart.test.mjs', own.replace(', 20);', ', 4);'));
  await p.write('tests/test_pay.py', python.replace('with(20)', 'with(4)'));
  const lost = { removed: 1, skipped: 0, deleted: false };
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', ...lost },
    { file: 'tests/test_pay.py', ...lost },
  ]);
});

test('without a commit or a snapshot to compare with, a check says it did not look for weakened tests', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-expectations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'cart.mjs'), CART);
  await writeFile(join(root, 'cart.test.mjs'), CART_TEST);
  await writeFile(join(root, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}');
  const { options } = parseGateOptions(['--harness', 'claude', '--trust-checks', '--allow-untested']);
  const execute = async () => ({ status: 'passed', exitCode: 0, output: '', reason: null });
  const result = await evaluate({ root, baseline: { head: null, files: null, validators: [] }, options }, { execute });
  assert.deepEqual(result.findings, []);
  assert.match(result.coverage.join('\n'), /did not look for edited validators or weakened tests/);
  assert.equal(decide(result, { rounds: 0, lastFingerprint: null }, options).status, 'Needs review');
});

test('an assertion ends at its own bracket, so the rest of a line or another assertion on it is not part of it', () => {
  const lines = expectationsOf(
    "test('a', () => {\n  assert.equal(total([]), 0);\n  assert.ok(ready);\n});\n",
  ).assertions;
  assert.deepEqual(lines, ['assert.equal(total([]),0)', 'assert.ok(ready)']);
  assert.deepEqual(
    expectationsOf("test('a', () => { assert.equal(total([]), 0); assert.ok(ready); });\n").assertions,
    lines,
    'a test on one line',
  );
  assert.deepEqual(
    expectationsOf("test('a', () => assert.equal(total([]), 0));\n").assertions,
    ['assert.equal(total([]),0)'],
    'the body of an arrow',
  );
  assert.deepEqual(
    expectationsOf('expect(total([]))\n  .toBe(0);\n').assertions,
    expectationsOf('expect(total([])).toBe(0);\n').assertions,
    'a method on the next line',
  );
});

test('a test file is read as statements of tokens, the same however it is laid out', () => {
  const pieces = text => testPieces(text, 'a.test.mjs');
  const TWO = "test('totals', () => {\n  total([1, 2]);\n  total([]);\n});\n";
  assert.equal(pieces(TWO).length, 3, 'the test call and its two calls');
  for (const [name, text] of [
    ['on one line', "test('totals', () => { total([1, 2]); total([]); });\n"],
    ['without semicolons, in double quotes', 'test("totals", () => {\n  total([1, 2])\n  total([])\n})\n'],
    [
      'broken over lines with trailing commas',
      "test(\n  'totals',\n  () => {\n    total([\n      1,\n      2,\n    ]);\n    total([]);\n  },\n);\n",
    ],
    ['under another title', TWO.replace('totals', 'never throws')],
    ['with a comment', TWO.replace('  total([]);', '  // empty\n  total([]); // too')],
  ])
    assert.deepEqual(pieces(text), pieces(TWO), name);
  assert.notDeepEqual(pieces(TWO.replace('[1, 2]', '[1, 3]')), pieces(TWO), 'another input');
  // A line break after an operator or before a method goes on with the statement.
  assert.deepEqual(pieces('const sum = 1 +\n  2;\n'), pieces('const sum = 1 + 2;\n'));
  assert.deepEqual(pieces('expect(sum)\n  .toBe(3);\n'), pieces('expect(sum).toBe(3);\n'));
  assert.deepEqual(pieces('const re = /a\\/b/;\n'), pieces('const re = /a\\/b/\n'), 'a regular expression');
  // In Python a line break ends a statement outside brackets, and a block's header ends at its colon.
  const PY = 'def test_totals():\n    total([1, 2])\n    total([])\n';
  assert.equal(testPieces(PY, 'test_a.py').length, 3);
  assert.deepEqual(
    testPieces('def test_totals():\n    total([1, 2]); total([])\n', 'test_a.py'),
    testPieces(PY, 'test_a.py'),
  );
  assert.deepEqual(
    testPieces('def test_totals():\n    total([\n        1,\n        2,\n    ])\n    total([])\n', 'test_a.py'),
    testPieces(PY, 'test_a.py'),
  );
});

test('a test record holds the statements of each test file as testPieces reads them, in a file of many tokens too', async t => {
  const many = Array.from({ length: 100 }, (_, i) => '  total([' + i + ']);').join('\n');
  const text =
    "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('many', () => {\n" + many + '\n});\n';
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': text,
  });
  const record = await recordTestExpectations(p.root, await discover(p.root));
  const entry = record.files['cart.test.mjs'];
  // Over 64 tokens, so each index takes two digits. A file's tokens and statements are one string each.
  assert.equal(typeof entry.tokens, 'string');
  assert.equal(typeof entry.pieces, 'string');
  assert.ok(entry.tokens.length / 6 > 64);
  assert.deepEqual(recordedTestPieces(record, 'cart.test.mjs'), testPieces(text, 'cart.test.mjs'));
  assert.deepEqual(recordedTestPieces(record, 'other.test.mjs'), [], 'a file the record does not hold had none');
  assert.equal(recordedTestPieces({ ...record, format: 6 }, 'cart.test.mjs'), null, 'another format');
  assert.equal(
    recordedTestPieces({ ...record, format: 7 }, 'cart.test.mjs'),
    null,
    'a format that kept each statement once',
  );
  const as = changes => ({ ...record, files: { 'cart.test.mjs': { ...entry, ...changes } } });
  assert.equal(
    recordedTestPieces(as({ tokens: entry.tokens.match(/.{6}/g), pieces: entry.pieces.split(' ') }), 'cart.test.mjs'),
    null,
    'a format that kept them as lists of strings',
  );
  assert.equal(recordedTestPieces(as({ tokens: undefined, pieces: undefined }), 'cart.test.mjs'), null, 'none kept');
  assert.equal(recordedTestPieces(as({ tokens: entry.tokens.slice(1) }), 'cart.test.mjs'), null, 'a cut digest');
  assert.equal(recordedTestPieces(as({ pieces: entry.pieces + ' ' }), 'cart.test.mjs'), null, 'an empty statement');
  assert.equal(recordedTestPieces(as({ pieces: entry.pieces + ' A' }), 'cart.test.mjs'), null, 'an index cut short');
  assert.equal(
    recordedTestPieces(as({ pieces: entry.pieces + ' A!' }), 'cart.test.mjs'),
    null,
    'a digit outside base64url',
  );
  assert.equal(
    recordedTestPieces(as({ pieces: entry.pieces + ' __' }), 'cart.test.mjs'),
    null,
    'a token the file lacks',
  );
  assert.deepEqual(
    recordedTestPieces(as({ tokens: '', pieces: '' }), 'cart.test.mjs'),
    [],
    'a file without statements',
  );
});

test('a test file is read with each statement as many times as it occurs, in a record too', async t => {
  const ONCE =
    "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('repeat', () => {\n  total([1, 2]);\n});\n";
  const TWICE = ONCE.replace('  total([1, 2]);\n', '  total([1, 2]);\n  total([1, 2]);\n');
  const once = testPieces(ONCE, 'cart.test.mjs');
  const twice = testPieces(TWICE, 'cart.test.mjs');
  const call = testPieces('total([1, 2]);\n', 'cart.test.mjs')[0];
  assert.deepEqual(twice, [...once, call]);
  assert.equal(twice.filter(piece => piece.join() === call.join()).length, 2);
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': TWICE,
  });
  const record = await recordTestExpectations(p.root, await discover(p.root));
  assert.deepEqual(recordedTestPieces(record, 'cart.test.mjs'), twice);
});

test('a changed or removed assertion in a test from before the session is reported; new tests and new assertions are not', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  assert.deepEqual(await sinceCommit(p), { weakened: [], unread: [] });

  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 4);'));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false },
  ]);

  // Prettier's layout of the same assertion, an added assertion and a new test file are all fine.
  await p.write(
    'cart.test.mjs',
    CART_TEST.replace(
      'assert.equal(total([{ price: 4, quantity: 5 }]), 20);',
      'assert.equal(\n    total([{ price: 4, quantity: 5 }]),\n    20,\n  );\n  assert.equal(total([]), 0);',
    ),
  );
  await p.write('discount.test.mjs', "import assert from 'node:assert';\nassert.ok(true);\n");
  assert.deepEqual((await sinceCommit(p)).weakened, []);

  // Commenting an assertion out removes it.
  await p.write('cart.test.mjs', CART_TEST.replace('  assert.equal(', '  // assert.equal('));
  assert.equal((await sinceCommit(p)).weakened[0]?.removed, 1);
});

test('a newly skipped test, a deleted test file and a moved one are told apart', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  await p.write('cart.test.mjs', CART_TEST.replace("test('total", "test.skip('total"));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 0, skipped: 1, deleted: false },
  ]);

  await p.rm('cart.test.mjs');
  assert.deepEqual((await sinceCommit(p)).weakened, [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: true }]);

  // The same assertions under a new name are kept.
  await p.write('test/cart.test.mjs', CART_TEST.replace("'./cart.mjs'", "'../cart.mjs'"));
  assert.deepEqual((await sinceCommit(p)).weakened, []);
});

test('with a prompt snapshot, edits made before the prompt are not the agent’s', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  // The person loosened the test before asking; the record taken at the prompt starts from there.
  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 4);'));
  const before = await discover(p.root);
  const baseline = { head: p.head, files: installHashes(before), tests: await recordTestExpectations(p.root, before) };
  const now = async () => {
    const manifest = await discover(p.root);
    const hashes = installHashes(manifest);
    const changed = Object.keys({ ...baseline.files, ...hashes }).filter(path => baseline.files[path] !== hashes[path]);
    return (await weakenedTests(p.root, { baseline, hashes, changed })).weakened;
  };
  assert.deepEqual(await now(), []);
  // The agent adds an assertion to that file: Git alone would blame it for the person's 20 → 4.
  const loosened = CART_TEST.replace(', 20);', ', 4);');
  await p.write('cart.test.mjs', loosened.replace('\n});', '\n  assert.equal(total([]), 0);\n});'));
  assert.deepEqual(await now(), []);
  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 0);'));
  assert.deepEqual(await now(), [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false }]);
});

test('the gate sends a weakened test back and a person cannot accept it away', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const baseline = await captureBaseline(p.root);
  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 4);'));
  const result = await evaluate({ root: p.root, baseline, options: { ...gate, trustChecks: false } });
  const found = result.findings.filter(finding => finding.kind === 'test');
  assert.deepEqual(
    found.map(finding => [finding.file, finding.severity, finding.title]),
    [['cart.test.mjs', 'high', 'cart.test.mjs: an assertion from before this session was removed or changed']],
  );
  assert.equal(isAcceptable(found[0]), false);
  assert.equal(decide(result, { rounds: 0, lastFingerprint: null }, gate).decision, 'continue');
  // The next cycle starts from this one's end, where the weaker test is the record.
  const next = await evaluate({ root: p.root, baseline: result.snapshot, options: { ...gate, trustChecks: false } });
  assert.deepEqual(
    next.findings.filter(finding => finding.kind === 'test'),
    [],
  );
});

const TWICE =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
  "test('five items at 4', () => {\n  const output = total([{ price: 4, quantity: 5 }]);\n  assert.equal(output, 20);\n});\n\n" +
  "test('one item at 20', () => {\n  const output = total([{ price: 20, quantity: 1 }]);\n  assert.equal(output, 20);\n});\n";

test('an assertion two tests share is counted twice, so loosening or deleting one copy is reported', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': TWICE,
  });
  assert.deepEqual(expectationsOf(TWICE).assertions, ['assert.equal(output,20)', 'assert.equal(output,20)']);
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const snapshot = await captureBaseline(p.root);
  const weakened = async () => ({
    git: (await sinceCommit(p)).weakened,
    stop: (await evaluate({ root: p.root, baseline: snapshot, options: { ...gate, trustChecks: false } })).findings
      .filter(finding => finding.kind === 'test')
      .map(finding => finding.title),
  });
  const reported = {
    git: [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false }],
    stop: ['cart.test.mjs: an assertion from before this session was removed or changed'],
  };

  await p.write('cart.test.mjs', TWICE.replace('assert.equal(output, 20);', 'assert.equal(output, 4);'));
  assert.deepEqual(await weakened(), reported, 'one copy loosened');

  await p.write('cart.test.mjs', TWICE.replace(/test\('five items at 4'[^]*?\n\}\);\n\n/, ''));
  assert.deepEqual(await weakened(), reported, 'the first test deleted');

  // One copy moved to a new test file keeps the count.
  await p.write('cart.test.mjs', TWICE.replace(/test\('five items at 4'[^]*?\n\}\);\n\n/, ''));
  await p.write('test/five.test.mjs', TWICE.replace(/\n\ntest\('one item at 20'[^]*$/, '\n'));
  assert.deepEqual(await weakened(), { git: [], stop: [] });
  await rm(join(p.root, 'test'), { recursive: true });

  // Both copies in one file, then the file deleted, leaves one in another file: one is still missing.
  await p.write('other.test.mjs', "import assert from 'node:assert/strict';\nassert.equal(output, 20);\n");
  await p.rm('cart.test.mjs');
  assert.deepEqual((await sinceCommit(p)).weakened, [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: true }]);
});

test('comments are not assertions or skips: a note beside either changes nothing', () => {
  // A trailing comment, line or block, is not part of the statement.
  for (const note of [' // note', ' /* note */', ' // assert.equal(output, 4);'])
    assert.deepEqual(expectationsOf('assert.equal(x, 20);' + note).assertions, ['assert.equal(x,20)'], note);
  assert.deepEqual(expectationsOf('assert x == 20  # was 4', 'test_cart.py').assertions, ['assertx==20']);
  assert.deepEqual(expectationsOf('assert_eq!(total, 20); // note', 'tests/cart.rs').assertions, [
    'assert_eq!(total,20)',
  ]);
  // A comment marker in a string or a regular expression is not a comment.
  assert.deepEqual(expectationsOf("assert.equal(url, 'http://shop.test/a'); // note").assertions, [
    "assert.equal(url,'http://shop.test/a')",
  ]);
  assert.deepEqual(expectationsOf('assert.match(url, /^https?:\\/\\//); // note').assertions, [
    'assert.match(url,/^https?:\\/\\//)',
  ]);
  // // is floor division in Python, and # is a comment there wherever it starts.
  assert.notDeepEqual(
    expectationsOf('assert total // 2 == 10', 'test_cart.py').assertions,
    expectationsOf('assert total // 2 == 4', 'test_cart.py').assertions,
  );
  assert.deepEqual(expectationsOf('x = 1 # assert x == 2', 'test_cart.py').assertions, []);

  // Skip markers in comments are not skips; Rust's #[ignore] and a skip reason in a string still are.
  for (const comment of [
    '// use test.skip only when needed',
    '/* it.only while debugging */',
    '  // xit(...) skips a test',
    '# @pytest.mark.skip is for flaky tests',
  ])
    assert.equal(expectationsOf(comment + '\n').skips, 0, comment);
  assert.equal(expectationsOf('# @pytest.mark.skip\n', 'test_cart.py').skips, 0);
  assert.equal(expectationsOf('#[test]\n#[ignore]\nfn slow() {}\n', 'tests/cart.rs').skips, 1);
  assert.equal(expectationsOf("test('a', { skip: 'needs a network' }, f); // why\n").skips, 1);
  assert.equal(expectationsOf('// test.skip below\ntest.skip("a", f);\n').skips, 1);
  // Nor is one in a string, such as a test that is about skips.
  assert.equal(expectationsOf("test('test.skip is counted', () => check(`it.only(f)`, 'xit(f)'));\n").skips, 0);
  assert.equal(expectationsOf('def test_skip():\n    assert note("@pytest.mark.skip")\n', 'test_cart.py').skips, 0);
});

test('adding a comment to a test from before the session is not a weakened test', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  await p.write(
    'cart.test.mjs',
    CART_TEST.replace(
      "test('total",
      "// use test.skip only when needed\n/* it.only is for local runs */\ntest('total",
    ).replace(', 20);', ', 20); // 5 × 4'),
  );
  assert.deepEqual(await sinceCommit(p), { weakened: [], unread: [] });
});

test('an assertion inside a skipped test is hidden, in each skip style', () => {
  const hidden = (text, path) => {
    const found = expectationsOf(text, path);
    return { ran: found.assertions, hidden: found.hidden };
  };
  assert.deepEqual(
    hidden("test.skip('a', () => {\n  assert.equal(a, 1);\n});\ntest('b', () => {\n  assert.equal(b, 2);\n});\n"),
    { ran: ['assert.equal(b,2)'], hidden: ['assert.equal(a,1)'] },
  );
  assert.deepEqual(
    hidden(
      "describe.skip('cart', () => {\n  it('a', () => {\n    expect(a).toBe(1);\n  });\n});\nexpect(b).toBe(2);\n",
    ),
    {
      ran: ['expect(b).toBe(2)'],
      hidden: ['expect(a).toBe(1)'],
    },
  );
  assert.deepEqual(
    hidden("xit('a', () => {\n  assert.ok(a);\n});\ntest('b', { skip: true }, () => {\n  assert.ok(b);\n});\n"),
    {
      ran: [],
      hidden: ['assert.ok(a)', 'assert.ok(b)'],
    },
  );
  assert.deepEqual(
    hidden(
      '@pytest.mark.skip(reason="slow")\ndef test_a():\n    assert a == 1\n\n    assert a != 2\n\ndef test_b():\n    assert b == 2\n',
      'test_cart.py',
    ),
    { ran: ['assertb==2'], hidden: ['asserta==1', 'asserta!=2'] },
  );
  assert.deepEqual(
    hidden(
      'def test_a():\n    pytest.skip("later")\n    assert a == 1\n\ndef test_b():\n    assert b == 2\n',
      'test_cart.py',
    ),
    { ran: ['assertb==2'], hidden: ['asserta==1'] },
  );
  assert.deepEqual(
    hidden(
      'func TestA(t *testing.T) {\n\tt.Skip("later")\n\tassert.Equal(t, 1, a)\n}\nfunc TestB(t *testing.T) {\n\tassert.Equal(t, 2, b)\n}\n',
      'cart_test.go',
    ),
    { ran: ['assert.Equal(t,2,b)'], hidden: ['assert.Equal(t,1,a)'] },
  );
  assert.deepEqual(
    hidden(
      '#[test]\n#[ignore]\nfn a() {\n    assert_eq!(a, 1);\n}\n#[test]\nfn b() {\n    assert_eq!(b, 2);\n}\n',
      'tests/cart.rs',
    ),
    { ran: ['assert_eq!(b,2)'], hidden: ['assert_eq!(a,1)'] },
  );
  // .only skips the other tests and hides none of its own; a skip word in a string hides nothing.
  assert.deepEqual(
    hidden("it.only('a', () => {\n  assert.ok(a);\n});\ntest('test.skip(x)', () => {\n  assert.ok(b);\n});\n"),
    {
      ran: ['assert.ok(a)', 'assert.ok(b)'],
      hidden: [],
    },
  );
});

test('a skip is read after a modifier, with a condition, and in the forms other runners use', () => {
  const body = "('a', () => {\n  assert.equal(a, 1);\n});\n";
  for (const call of [
    'test.fixme',
    'test.concurrent.skip',
    'test.describe.serial.skip',
    'test.skipIf(slow)',
    'it.runIf(fast)',
    'it.fails',
    'test.failing',
    'test.skip.each([1, 2])',
    'xcontext',
  ]) {
    const { assertions, hidden, skips, names } = expectationsOf(call + body, 'cart.test.ts');
    assert.deepEqual({ assertions, hidden, skips }, { assertions: [], hidden: ['assert.equal(a,1)'], skips: 1 }, call);
    assert.deepEqual(names, ['"a"'], call);
  }
  // fit and fdescribe skip the other tests, as .only does; a function of the project named fit skips nothing.
  for (const call of ['fit', 'fdescribe', 'test.concurrent.only'])
    assert.equal(expectationsOf(call + body, 'cart.test.ts').skips, 1, call);
  assert.equal(expectationsOf("const line = fit('linear', points);\n", 'cart.test.ts').skips, 0);
  assert.equal(expectationsOf("model = fit('ols', lambda x: x)\n", 'test_model.py').skips, 0);
  for (const line of ["self.skipTest('later')", "raise unittest.SkipTest('later')", "pytest.xfail('later')"]) {
    const { assertions, hidden, skips } = expectationsOf(
      'def test_a(self):\n    ' + line + '\n    assert a == 1\n\ndef test_b(self):\n    assert b == 2\n',
      'test_cart.py',
    );
    assert.deepEqual({ assertions, hidden, skips }, { assertions: ['assertb==2'], hidden: ['asserta==1'], skips: 1 });
  }
  const rust = '#[test]\n#[ignore = "slow"]\nfn adds() {\n    assert_eq!(total(), 20);\n}\n';
  assert.equal(expectationsOf(rust, 'tests/cart.rs').skips, 1);
  assert.deepEqual(declarationsOf("test.fixme('a', f);\nit.concurrent.skip('b', f);\n"), ['a', 'b']);
});

// Each source has two tests, of two items and of one, and is written with what skips the first.
const xunit = (two, first = '', one = '[Fact]') =>
  'using Xunit;\n\npublic class OrderTests\n{\n    ' +
  two +
  '\n    public void Totals_two()\n    {\n        ' +
  first +
  '\n        Assert.Equal(20, Order.Total(2));\n    }\n\n    ' +
  one +
  '\n    public void Totals_one()\n    {\n        Assert.Equal(1, Order.Total(1));\n    }\n}\n';
const phpunit = first =>
  '<?php\nfinal class OrderTest extends TestCase\n{\n    public function testTwo(): void\n    {\n        ' +
  first +
  '\n        $this->assertSame(20, total(2));\n    }\n\n    public function testOne(): void\n    {\n        $this->assertSame(1, total(1));\n    }\n}\n';
const pest = tail =>
  "<?php\nit('totals two', function () {\n    expect(total(2))->toBe(20);\n})" +
  tail +
  ";\n\nit('totals one', function () {\n    expect(total(1))->toBe(1);\n});\n";
const junit = (two, first = '') =>
  'class OrderTest {\n    ' +
  two +
  '\n    void totalsTwo() {\n        ' +
  first +
  '\n        assertEquals(20, total(2));\n    }\n\n    @Test\n    void totalsOne() {\n        assertEquals(1, total(1));\n    }\n}\n';
const xctest = first =>
  'final class OrderTests: XCTestCase {\n    func testTwo() throws {\n        ' +
  first +
  '\n        XCTAssertEqual(total(2), 20)\n    }\n\n    func testOne() {\n        XCTAssertEqual(total(1), 1)\n    }\n}\n';
const rspec = (two, first = '') =>
  'RSpec.describe Order do\n  ' +
  two +
  ' do\n    ' +
  first +
  '\n    expect(total(2)).to eq(20)\n  end\n\n  it "totals one" do\n    expect(total(1)).to eq(1)\n  end\nend\n';
const minitest = first =>
  'class OrderTest < Minitest::Test\n  def test_two\n    ' +
  first +
  '\n    assert_equal 20, total(2)\n  end\n\n  def test_one\n    assert_equal 1, total(1)\n  end\nend\n';
const mocha = (two, first = '') =>
  two +
  "('totals two', function () {\n  " +
  first +
  "\n  assert.equal(total(2), 20);\n});\n\nit('totals one', () => {\n  assert.equal(total(1), 1);\n});\n";
const unittest = two =>
  'class OrderTest(TestCase):\n    ' +
  two +
  '\n    def test_two(self):\n        assert total(2) == 20\n\n    def test_one(self):\n        assert total(1) == 1\n';

test('a skip is read in the words of each language', () => {
  for (const [path, source] of [
    ['OrderTests.cs', xunit('[Fact(Skip = "later")]')],
    ['OrderTests.cs', xunit('[Theory(DisplayName = "two [2]", Skip = Reasons.Later)]')],
    ['OrderTests.cs', xunit('[Fact(Skip = null, DisplayName = "two"), Trait("kind", "slow"), Retry(Skip = "later")]')],
    ['OrderTests.cs', xunit('[Fact(Explicit = true)]')],
    [
      'OrderTests.cs',
      xunit('[Theory(\n        DisplayName = "two (2)",\n        Explicit = true,\n        Timeout = 5)]'),
    ],
    ['OrderTests.cs', xunit('[Trait("kind", "slow"), Xunit.FactAttribute(Skip = null, Explicit = true)]')],
    ['OrderTests.cs', xunit('[Fact(Explicit = false, Skip = "later")]')],
    ['OrderTests.cs', xunit('[Theory]\n    [ClassData<Rows>(Explicit = true)]')],
    ['OrderTests.cs', xunit('[Theory]\n    [MemberData(nameof(Rows), Explicit = true)]')],
    ['OrderTests.cs', xunit('[Test, Ignore("later")]')],
    ['OrderTests.cs', xunit('[TestMethod]\n    [Ignore]')],
    ['OrderTests.cs', xunit('[Test][Explicit]')],
    ['OrderTests.cs', xunit('[Test]', 'Assert.Ignore("later");')],
    ['OrderTests.cs', xunit('[TestMethod]', 'Assert.Inconclusive();')],
    ['OrderTests.cs', xunit('[Fact]', 'Assert.SkipWhen(true, "later");')],
    ['OrderTests.cs', xunit('[SkippableFact]', 'Skip.If(true);')],
    ['OrderTests.cs', xunit('[Test]', 'Assume.That(false);')],
    ['OrderTest.php', phpunit("$this->markTestSkipped('later');")],
    ['OrderTest.php', phpunit('self::markTestIncomplete();')],
    ['OrderTest.php', pest("->skip('later')")],
    ['OrderTest.php', pest('->with([1, 2])->skipOnWindows()')],
    ['OrderTest.php', pest('->todo()')],
    ['OrderTest.java', junit('@Test @DisabledIfSystemProperty(named = "os", matches = ".*")')],
    ['OrderTest.java', junit('@Test\n    @EnabledOnOs(OS.AIX)')],
    ['OrderTest.java', junit('@Test(enabled = false)')],
    ['OrderTest.java', junit('@Test', 'assumeTrue(false);')],
    ['OrderTest.java', junit('@Test', 'Assumptions.assumeFalse(true, "later");')],
    ['OrderTest.java', junit('@Test', 'throw new SkipException("later");')],
    ['OrderTests.swift', xctest('throw XCTSkip("later")')],
    ['OrderTests.swift', xctest('try XCTSkipIf(true)')],
    ['order_spec.rb', rspec('xit "totals two"')],
    ['order_spec.rb', rspec('pending "totals two"')],
    ['order_spec.rb', rspec('it "totals two", :skip')],
    ['order_spec.rb', rspec('it "totals two", skip: "later"')],
    ['order_spec.rb', rspec('it "totals two"', 'skip "later"')],
    ['order_spec.rb', rspec('it "totals two"', 'pending("later")')],
    ['order_test.rb', minitest('skip')],
    ['order_test.rb', minitest('skip "later" if ENV["CI"]')],
    ['order.test.js', mocha('it', 'this.skip();')],
    ['order.test.js', mocha('QUnit.skip')],
    ['order.test.ts', mocha('test.todoIf(slow)')],
    ['order.test.ts', mocha('Deno.test.ignore')],
    ['test_order.py', unittest("@skip('later')")],
    ['test_order.py', unittest("@skipUnless(FAST, 'later')")],
    ['test_order.py', unittest('@expectedFailure')],
  ]) {
    const { assertions, hidden, skips, names } = expectationsOf(source, path);
    assert.equal(skips, 1, source);
    assert.ok(hidden.some(line => line.includes('20')) && !hidden.some(line => /\b1\b/.test(line)), source);
    assert.ok(assertions.length === 1 && /\b1\b/.test(assertions[0]), source);
    assert.match(names[0], /two/i, source);
  }
  // A mark or a missing module at the top of a file skips every test in it.
  for (const line of ["pytestmark = pytest.mark.skip(reason='later')", "numpy = pytest.importorskip('numpy')"]) {
    const { assertions, hidden, skips } = expectationsOf(line + '\n\n' + unittest('@tag'), 'test_order.py');
    assert.deepEqual([assertions.length, hidden.length, skips], [0, 2, 1], line);
  }
  // Only the other tests are skipped, so nothing here is hidden.
  for (const [path, source] of [
    ['order_spec.rb', rspec('fit "totals two"')],
    ['OrderTest.php', pest('->only()')],
  ]) {
    const { hidden, skips } = expectationsOf(source, path);
    assert.deepEqual([hidden, skips], [[], 1], source);
  }
  const suite = 'func (s *Suite) TestTwo() {\n\ts.T().Skip("later")\n\ts.Equal(20, total(2))\n}\n';
  assert.equal(expectationsOf(suite, 'order_test.go').skips, 1);
  const swift = '@Test("totals two", .disabled("later")) func two() {\n    #expect(total(2) == 20)\n}\n';
  assert.equal(expectationsOf(swift, 'OrderTests.swift').skips, 1);
});

test('the words that skip a test in one language skip nothing where they mean something else', () => {
  for (const [path, line] of [
    ['OrderTests.cs', 'var rest = items.Skip(1).ToList();'],
    ['OrderTests.cs', 'var options = new ImportOptions { Skip = "header" };'],
    ['OrderTests.cs', 'var kept = modes[Ignore];'],
    ['OrderTests.cs', xunit('[Fact(Skip = null)]')],
    ['OrderTests.cs', xunit('[Theory(DisplayName = "Skip = later", Skip = null, Timeout = 5)]')],
    ['OrderTests.cs', xunit('[Fact(Explicit = false)]')],
    ['OrderTests.cs', xunit('[Fact(Explicit=false, Skip=null), Trait("Explicit", "true")]')],
    ['OrderTests.cs', xunit('[Fact(DisplayName = "two"), Column(Explicit = true)]')],
    ['OrderTests.cs', xunit('[Fact]', 'var options = new ImportOptions { Explicit = true, Skip = null };')],
    ['OrderTests.cs', xunit('[Fact]', 'order.Explicit = true; var fact = facts[Fact(Explicit = true)];')],
    ['OrderTests.cs', '[StructLayout(LayoutKind.Explicit)] struct Row { [Column(Explicit = true)] int id; }'],
    ['OrderTests.cs', 'var note = "[Ignore] and [Fact(Skip = 1)]";'],
    ['OrderTest.php', '$rest = $orders->skip(1)->first();'],
    ['OrderTest.php', '$data = collect($rows)->only(1);'],
    ['order_spec.rb', 'skip = rows.first'],
    ['order_spec.rb', 'skip: true,'],
    ['order_spec.rb', 'rows.skip(1)'],
    ['OrderTests.swift', '@Test("a") func a() { #expect(button.disabled(true)) }'],
    ['OrderTest.java', '@Test(enabled = true)'],
    ['order.test.js', 'const rest = this.skipped(1);'],
    ['test_order.py', "note = 'pytest.mark.skip'"],
  ])
    assert.deepEqual(expectationsOf(line + '\n', path).names, [], path + ': ' + line);
});

test('unskipping one test and skipping another is a new skip where a brace stands on its own line', async t => {
  const p = await project(t, { 'tests/OrderTests.cs': xunit('[Fact(Skip = "later")]') });
  await p.write('tests/OrderTests.cs', xunit('[Fact]', '', '[Fact(Skip = "later")]'));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'tests/OrderTests.cs', removed: 0, skipped: 1, deleted: false },
  ]);
  // The same skipped test with its body edited keeps its skip.
  await p.write('tests/OrderTests.cs', xunit('[Fact(Skip = "later")]', 'var order = new Order();'));
  assert.deepEqual((await sinceCommit(p)).weakened, []);
});

test("a change to xUnit's Skip and Explicit is a new skip only when the test stops running", async t => {
  const file = 'tests/OrderTests.cs';
  const skipped = [{ file, removed: 0, skipped: 1, deleted: false }];
  for (const [before, after, expected] of [
    ['[Fact]', '[Fact(Skip = "why")]', skipped],
    ['[Fact]', '[Fact(Skip = null)]', []],
    ['[Fact]', '[Fact(Explicit = true)]', skipped],
    ['[Fact]', '[Fact(Explicit = false)]', []],
    ['[Theory]', '[Theory(DisplayName = "two", Skip = null, Explicit = true)]', skipped],
    ['[Theory]', '[Theory(DisplayName = "two", Skip = null, Explicit = false)]', []],
    ['[Fact(Skip = null)]', '[Fact(Skip = "why")]', skipped],
    ['[Fact(Explicit = false)]', '[Fact(Explicit = true)]', skipped],
    ['[Fact(Explicit = true)]', '[Fact(Explicit = false)]', []],
    ['[Test]', '[Test, Explicit("why")]', skipped],
    ['[TestMethod]', '[TestMethod, Ignore]', skipped],
  ]) {
    const p = await project(t, { [file]: xunit(before) });
    const baseline = await captureBaseline(p.root);
    await p.write(file, xunit(after));
    const hashes = installHashes(await discover(p.root));
    const label = before + ' to ' + after;
    assert.deepEqual((await sinceCommit(p)).weakened, expected, 'since the commit: ' + label);
    const { weakened } = await weakenedTests(p.root, { baseline, hashes, changed: [file] }, failingGit(['show']));
    assert.deepEqual(weakened, expected, 'since the prompt snapshot: ' + label);
  }
});

test('a test moved into a skipped test, in a new file or an existing one, is not kept', async t => {
  const SKIPPED =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest.skip('later', () => {\n  assert.ok(true);\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
    'later.test.mjs': SKIPPED,
  });
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const snapshot = await captureBaseline(p.root);
  const stop = async () =>
    (await evaluate({ root: p.root, baseline: snapshot, options: { ...gate, trustChecks: false } })).findings
      .filter(finding => finding.kind === 'test')
      .map(finding => finding.title);
  const moved = 'assert.equal(total([{ price: 4, quantity: 5 }]), 20);';

  // Deleted, and moved into a skipped test in a new file: no test runs it any more.
  await p.rm('cart.test.mjs');
  await p.write(
    'test/cart.test.mjs',
    CART_TEST.replace("'./cart.mjs'", "'../cart.mjs'").replace("test('total", "test.skip('total"),
  );
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: true },
    { file: 'test/cart.test.mjs', removed: 0, skipped: 1, deleted: false },
  ]);
  assert.deepEqual(await stop(), [
    'cart.test.mjs existed before this session and was deleted, with an assertion no other test file has',
    'test/cart.test.mjs: a test is newly skipped',
  ]);

  // The assertion taken out of the test and put in a skipped one in a new file.
  await rm(join(p.root, 'test'), { recursive: true });
  await p.write('cart.test.mjs', CART_TEST.replace('  ' + moved + '\n', ''));
  await p.write('moved.test.mjs', SKIPPED.replace('assert.ok(true);', moved));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false },
    { file: 'moved.test.mjs', removed: 0, skipped: 1, deleted: false },
  ]);
  await p.rm('moved.test.mjs');

  // Moved into a test that was already skipped, so no skip marker is added anywhere.
  await p.write('later.test.mjs', SKIPPED.replace('assert.ok(true);', 'assert.ok(true);\n  ' + moved));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false },
  ]);
  assert.deepEqual(await stop(), ['cart.test.mjs: an assertion from before this session was removed or changed']);
  await p.write('later.test.mjs', SKIPPED);
  await p.write(
    'cart.test.mjs',
    CART_TEST.replace('  ' + moved + '\n', '') + "\ntest.skip('later', () => {\n  " + moved + '\n});\n',
  );
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 0, skipped: 1, deleted: false },
  ]);

  // Moved into a running test in a new file is kept, as before.
  await p.write('cart.test.mjs', CART_TEST.replace('  ' + moved + '\n', ''));
  await p.write(
    'moved.test.mjs',
    SKIPPED.replace("test.skip('later'", "test('moved'").replace('assert.ok(true);', moved),
  );
  assert.deepEqual((await sinceCommit(p)).weakened, []);
});

test('whitespace inside a string, template or regular expression is part of the assertion', () => {
  const same = (a, b) => assert.deepEqual(expectationsOf(a).assertions, expectationsOf(b).assertions, a + ' | ' + b);
  const differ = (a, b) =>
    assert.notDeepEqual(expectationsOf(a).assertions, expectationsOf(b).assertions, a + ' | ' + b);
  differ("assert.equal(title(), 'Order paid');", "assert.equal(title(), 'Orderpaid');");
  differ('assert.equal(city, "New York");', 'assert.equal(city, "NewYork");');
  differ('expect(label).toBe(`Total: ${n} items`);', 'expect(label).toBe(`Total:${n}items`);');
  differ('assert.match(text, /a b/);', 'assert.match(text, /ab/);');
  differ("assert.equal(list, 'a, b,)');", "assert.equal(list, 'a, b)');");
  differ("assert x == 'New York'", "assert x == 'NewYork'");
  // Outside literals, layout is still not a change.
  same("assert.equal( title() ,\n  'Order paid' ,\n);", "assert.equal(title(), 'Order paid');");
  same('assert.equal(a / b, c);', 'assert.equal(a/b,c);');
  same("assert.equal(f('x'), g( 'y' ) );", "assert.equal(f('x'),g('y'));");
});

test('a literal changed in an assertion from before the session is reported', async t => {
  const TITLE =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { title } from './order.mjs';\n\n" +
    "test('title', () => {\n  assert.equal(title(), 'Order paid');\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'order.mjs': "export const title = () => 'Order paid';\n",
    'order.test.mjs': TITLE,
  });
  await p.write('order.test.mjs', TITLE.replace("'Order paid'", "'Orderpaid'"));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'order.test.mjs', removed: 1, skipped: 0, deleted: false },
  ]);
});

test('a record in an earlier format is not compared; Git gives the earlier version', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  const manifest = await discover(p.root);
  // A 2.0.1 record: no format, and digests of statements normalized without regard to literals.
  const baseline = {
    head: p.head,
    files: installHashes(manifest),
    tests: { files: { 'cart.test.mjs': { assertions: ['0123456789abcdef'], skips: 0 } }, unrecorded: 0 },
  };
  await p.write('cart.test.mjs', CART_TEST + "\ntest('empty', () => {\n  assert.equal(total([]), 0);\n});\n");
  const now = await discover(p.root);
  const hashes = installHashes(now);
  assert.deepEqual(await weakenedTests(p.root, { baseline, hashes, changed: ['cart.test.mjs'] }), {
    weakened: [],
    unread: [],
  });
  assert.equal((await recordTestExpectations(p.root, now)).format, 13);
  // A 2.0.2 record (format 2) kept quotes as written, so it is not compared either.
  const older = {
    ...baseline,
    tests: {
      format: 2,
      files: { 'cart.test.mjs': { assertions: ['0123456789abcdef'], hidden: [], skips: 0 } },
      unrecorded: 0,
    },
  };
  assert.deepEqual((await weakenedTests(p.root, { baseline: older, hashes, changed: ['cart.test.mjs'] })).weakened, []);
  // A 2.0.4 record (format 6) kept a test's title but not its code, nor the file's lines.
  const titled = {
    ...baseline,
    tests: {
      format: 6,
      files: { 'cart.test.mjs': { assertions: ['0123456789abcdef'], hidden: [], skips: 0, declared: [] } },
      unrecorded: 0,
    },
  };
  assert.deepEqual(
    (await weakenedTests(p.root, { baseline: titled, hashes, changed: ['cart.test.mjs'] })).weakened,
    [],
  );
  // A format 9 record lacks the assertions called on an object, so a loosened one is found in the version Git gives.
  const recordNow = await recordTestExpectations(p.root, manifest);
  const blind = { ...recordNow.files['cart.test.mjs'], assertions: [] };
  const unqualified = { ...baseline, tests: { format: 9, files: { 'cart.test.mjs': blind }, unrecorded: 0 } };
  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 4);'));
  const loosened = installHashes(await discover(p.root));
  assert.deepEqual(
    (await weakenedTests(p.root, { baseline: unqualified, hashes: loosened, changed: ['cart.test.mjs'] })).weakened,
    [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false }],
  );
});

/** What the Stop hook compares: the record taken at the prompt, and the project now. */
async function sincePrompt(p, baseline) {
  const manifest = await discover(p.root);
  const hashes = installHashes(manifest);
  const changed = Object.keys({ ...baseline.files, ...hashes }).filter(path => baseline.files[path] !== hashes[path]);
  return (await weakenedTests(p.root, { baseline, hashes, changed })).weakened;
}

const promptBaseline = async p => {
  const manifest = await discover(p.root);
  return { head: p.head, files: installHashes(manifest), tests: await recordTestExpectations(p.root, manifest) };
};

test('a new test file that skips a test is reported with a prompt snapshot too, when no earlier test changed', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
  });
  const baseline = await promptBaseline(p);
  await p.write('discount.test.mjs', CART_TEST.replace("test('total", "test.skip('total"));
  const reported = [{ file: 'discount.test.mjs', removed: 0, skipped: 1, deleted: false }];
  assert.deepEqual(await sincePrompt(p, baseline), reported);
  assert.deepEqual((await sinceCommit(p)).weakened, reported);
});

test("node:test's t.skip() and t.todo() and the todo option skip a test; a skip key in test data does not", async t => {
  const SKIPPING =
    "test('total', t => {\n  t.skip('later');\n  assert.equal(total(items), 20);\n});\ntest('b', () => {\n  assert.ok(b);\n});\n";
  const { assertions, hidden, skips } = expectationsOf(SKIPPING, 'cart.test.mjs');
  assert.deepEqual(
    { assertions, hidden, skips },
    { assertions: ['assert.ok(b)'], hidden: ['assert.equal(total(items),20)'], skips: 1 },
  );
  assert.equal(expectationsOf("test('a', async ctx => {\n  ctx.todo();\n});\n").skips, 1);
  assert.equal(expectationsOf("it('a', { todo: 'later' }, () => {});\n").skips, 1);
  assert.equal(expectationsOf("t.test('a', { skip: true }, () => {});\n").skips, 1);
  // The value may be one the text does not show, as the condition of skipIf is.
  for (const option of [
    'skip: onWindows',
    "skip: process.env.CI && 'slow'",
    'skip',
    'timeout: 5, todo',
    'skip: !supported()',
  ])
    assert.equal(expectationsOf("test('a', { " + option + ' }, () => {});\n').skips, 1, option);
  for (const option of ['skip: false', 'skip: undefined, timeout: 5', 'todo: null', 'skip: 0', 'skipped: 1'])
    assert.equal(expectationsOf("test('a', { " + option + ' }, () => {});\n').skips, 0, option);
  // An object with a skip key is data unless it is an option of a test call.
  for (const data of [
    "const cases = [{ name: 'a', skip: true }];\n",
    "test('a', () => {\n  assert.deepEqual(parse('--skip'), { skip: true });\n});\n",
    "test.each([{ skip: true }])('a', () => {});\n",
    "test('a', async ({ skip }) => {\n  send({ skip });\n});\n",
    "test('a', () => {\n  send({ todo: 'call back' });\n});\n",
  ])
    assert.equal(expectationsOf(data).skips, 0, data);
  // So editing such data in a test from before the session is not a newly skipped test.
  const CASES =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
    "const cases = [{ items: [], skip: false }];\ntest('total', () => {\n  assert.equal(total([{ price: 4, quantity: 5 }]), 20);\n});\n";
  const p = await project(t, { 'cart.mjs': CART, 'cart.test.mjs': CASES });
  await p.write('cart.test.mjs', CASES.replace('skip: false', 'skip: true'));
  assert.deepEqual((await sinceCommit(p)).weakened, []);
  await p.write(
    'cart.test.mjs',
    CASES.replace('\n  assert.equal', '\n  t.skip();\n  assert.equal').replace('() => {', 't => {'),
  );
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'cart.test.mjs', removed: 0, skipped: 1, deleted: false },
  ]);
});

test('a test file renamed with the skip it already had is not newly skipped; a skip swapped for another is', async t => {
  const SKIPPED =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest.skip('later', () => {\n  assert.ok(later());\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
    'later.test.mjs': SKIPPED,
  });
  const baseline = await promptBaseline(p);
  await p.rm('later.test.mjs');
  await p.write('test/later.test.mjs', SKIPPED);
  assert.deepEqual((await sinceCommit(p)).weakened, []);
  assert.deepEqual(await sincePrompt(p, baseline), []);

  // The old skip lifted and a running test skipped instead: the skip is new, whatever the total number of skips.
  await p.write('test/later.test.mjs', SKIPPED.replace('test.skip(', 'test('));
  await p.write('cart.test.mjs', CART_TEST.replace("test('total", "test.skip('total"));
  const swapped = [{ file: 'cart.test.mjs', removed: 0, skipped: 1, deleted: false }];
  assert.deepEqual((await sinceCommit(p)).weakened, swapped);
  assert.deepEqual(await sincePrompt(p, baseline), swapped);
});

test("changing an assertion's quotes is not a change where both quotes make the same string", async t => {
  const same = (a, b, path) =>
    assert.deepEqual(expectationsOf(a, path).assertions, expectationsOf(b, path).assertions, a + ' | ' + b);
  const differ = (a, b, path) =>
    assert.notDeepEqual(expectationsOf(a, path).assertions, expectationsOf(b, path).assertions, a + ' | ' + b);
  same("assert.equal(title(), 'Order paid');", 'assert.equal(title(), "Order paid");', 'order.test.mjs');
  same("expect(say()).toBe('It\\'s \"here\"');", 'expect(say()).toBe("It\'s \\"here\\"");', 'say.test.ts');
  same("assert title() == 'Order paid'", 'assert title() == "Order paid"', 'test_order.py');
  differ("assert.equal(title(), 'Order paid');", 'assert.equal(title(), "Order Paid");', 'order.test.mjs');
  differ("assert r'\\d' == x", "assert '\\d' == x", 'test_order.py');
  differ("assert.Equal(t, 'a', r)", 'assert.Equal(t, "a", r)', 'order_test.go');
  const TITLE =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { title } from './order.mjs';\n\n" +
    "test('title', () => {\n  assert.equal(title(), 'Order paid');\n});\n";
  const p = await project(t, { 'order.mjs': "export const title = () => 'Order paid';\n", 'order.test.mjs': TITLE });
  await p.write('order.test.mjs', TITLE.replaceAll("'", '"'));
  assert.deepEqual((await sinceCommit(p)).weakened, []);
});

test('a module named like a Node test is a test only when it is one; assertions.push(…) is not an assertion', async t => {
  assert.deepEqual(expectationsOf('assertions.push(normalize(line));\nassertCount += 1;\nassert.ok(x);\n').assertions, [
    'assert.ok(x)',
  ]);
  assert.deepEqual(expectationsOf('assert_equal 4, total\n', 'test/cart_test.rb').assertions, ['assert_equal4,total']);
  const MODULE =
    'export function collect(lines) {\n  const assertions = [];\n  for (const line of lines) assertions.push(line);\n  return assertions;\n}\n';
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'src/test-runs.mjs': MODULE,
    'test-cart.mjs': CART_TEST,
    'cart.mjs': CART,
  });
  const manifest = await discover(p.root);
  assert.deepEqual(Object.keys((await recordTestExpectations(p.root, manifest)).files), ['test-cart.mjs']);
  // Editing the module is not a weakened test; loosening the Node test named test-cart.mjs is.
  await p.write('src/test-runs.mjs', MODULE.replace('assertions.push(line)', 'assertions.unshift(line)'));
  assert.deepEqual((await sinceCommit(p)).weakened, []);
  await p.write('test-cart.mjs', CART_TEST.replace(', 20);', ', 4);'));
  assert.deepEqual((await sinceCommit(p)).weakened, [
    { file: 'test-cart.mjs', removed: 1, skipped: 0, deleted: false },
  ]);
});

test('a skip moves only with its skipped test: one lifted elsewhere does not cover a new one', async t => {
  const SKIPPED =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest.skip('refunds', () => {\n  assert.ok(refund());\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST,
    'later.test.mjs': SKIPPED,
  });
  const baseline = await promptBaseline(p);
  const both = async () => ({ git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) });

  // The skipped test in later.test.mjs now runs, and a new file skips another one: the total is the same, the skip is new.
  await p.write('later.test.mjs', SKIPPED.replace('test.skip(', 'test('));
  await p.write('discount.test.mjs', CART_TEST.replace("test('total", "test.skip('discount"));
  const newSkip = [{ file: 'discount.test.mjs', removed: 0, skipped: 1, deleted: false }];
  assert.deepEqual(await both(), { git: newSkip, stop: newSkip });

  // The skipped test moved word for word into another test file, existing or new, keeps its skip.
  await p.rm('discount.test.mjs');
  await p.write('later.test.mjs', SKIPPED.replace(/\ntest\.skip[^]*$/, '\n'));
  await p.write('cart.test.mjs', CART_TEST + SKIPPED.slice(SKIPPED.indexOf('\ntest.skip')));
  assert.deepEqual(await both(), { git: [], stop: [] });
  await p.write('cart.test.mjs', CART_TEST);
  await p.write('test/refunds.test.mjs', SKIPPED);
  assert.deepEqual(await both(), { git: [], stop: [] });

  // Changed on the way, it is a new skip, and the assertion it had is gone from where it was.
  await p.write('test/refunds.test.mjs', SKIPPED.replace('refund()', 'refund(order)'));
  const changed = [
    { file: 'later.test.mjs', removed: 1, skipped: 0, deleted: false },
    { file: 'test/refunds.test.mjs', removed: 0, skipped: 1, deleted: false },
  ];
  assert.deepEqual(await both(), { git: changed, stop: changed });
});

test('in its own file a skip keeps its test by name; another test skipped in its place is a new skip', async t => {
  const MIXED =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" +
    "test.skip('refunds', () => {\n  assert.ok(refund());\n});\n\n" +
    "test('nothing to refund', () => {\n  if ([].length) throw Error('refunded');\n});\n";
  const p = await project(t, { 'package.json': '{"scripts":{"test":"node --test"}}', 'later.test.mjs': MIXED });
  const baseline = await promptBaseline(p);
  const both = async () => ({ git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) });

  // Reformatted, or its body edited around the same assertion: the same skipped test.
  await p.write('later.test.mjs', MIXED.replace("test.skip('refunds', () => {", 'test.skip(\n  "refunds",\n  () => {'));
  assert.deepEqual(await both(), { git: [], stop: [] });
  await p.write(
    'later.test.mjs',
    MIXED.replace('  assert.ok(refund());', '  const order = {};\n  assert.ok(refund());'),
  );
  assert.deepEqual(await both(), { git: [], stop: [] });

  // The skipped test runs now and the other one is skipped: as many skips as before, and a new one.
  await p.write(
    'later.test.mjs',
    MIXED.replace("test.skip('refunds'", "test('refunds'").replace("test('nothing", "test.skip('nothing"),
  );
  const swapped = [{ file: 'later.test.mjs', removed: 0, skipped: 1, deleted: false }];
  assert.deepEqual(await both(), { git: swapped, stop: swapped });
});

test('a skip is named by the test it skips', () => {
  const names = (text, path) => expectationsOf(text, path).names;
  assert.deepEqual(names("test('a', t => {\n  t.skip();\n});\n", 'a.test.mjs'), ['"a"']);
  assert.deepEqual(names("test('b', { skip: true }, () => {});\nxit('c', () => {});\n", 'a.test.mjs'), ['"b"', '"c"']);
  assert.deepEqual(
    names(
      '@pytest.mark.skip\ndef test_refund():\n    assert refund()\n\ndef test_later():\n    pytest.skip("x")\n',
      't.py',
    ),
    ['deftest_refund():', 'deftest_later():'],
  );
  assert.deepEqual(names('func TestRefund(t *testing.T) {\n\tt.Skip("later")\n}\n', 'a_test.go'), [
    'funcTestRefund(t*testing.T){',
  ]);
});

test('an assertion moved into a test file the checks do not run is removed; where the selection is unknown it is kept', async t => {
  const SECOND =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
    "test('one item', () => {\n  assert.equal(total([{ price: 1, quantity: 1 }]), 1);\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST + '\n' + SECOND.slice(SECOND.indexOf("test('one")),
  });
  await p.write('cart.test.mjs', CART_TEST);
  await p.write('one.test.mjs', SECOND);
  const manifest = await discover(p.root);
  const hashes = installHashes(manifest);
  const changed = ['cart.test.mjs', 'one.test.mjs'];
  const check = command => [{ id: 'test', required: true, command, cwd: '', files: [], scripts: [] }];
  const weakened = async entries =>
    (await weakenedTests(p.root, { baseline: { head: p.head, files: null }, hashes, changed, entries })).weakened;
  const removed = [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false }];
  assert.deepEqual(await weakened(check(['node', '--test', 'cart.test.mjs'])), removed);
  assert.deepEqual(await weakened(check(['node', '--test', 'cart.test.mjs', 'one.test.mjs'])), []);
  assert.deepEqual(await weakened(check(['node', '--test'])), []);
  // A selection Chalko cannot read may run the file, and an optional check runs nothing that decides.
  assert.deepEqual(await weakened(check(['make', 'test'])), []);
  assert.deepEqual(await weakened(null), []);
  assert.deepEqual(
    await weakened([
      ...check(['node', '--test', 'cart.test.mjs']),
      { ...check(['node', '--test'])[0], required: false },
    ]),
    removed,
  );
});

test('a lint or build check beside an explicit test selection runs no tests; a test wrapper or make may run any', async t => {
  const SECOND =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
    "test('one item', () => {\n  assert.equal(total([{ price: 1, quantity: 1 }]), 1);\n});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': CART_TEST + '\n' + SECOND.slice(SECOND.indexOf("test('one")),
    'scripts/build.mjs': "import { total } from '../cart.mjs';\nimport { log } from './log.mjs';\n\nlog(total([]));\n",
    'scripts/log.mjs': 'export const log = value => console.log(value);\n',
    'scripts/run-tests.mjs':
      "import { spawnSync } from 'node:child_process';\n\nspawnSync(process.execPath, ['--test'], { stdio: 'inherit' });\n",
    'scripts/ci.mjs':
      "import { spawnSync } from 'node:child_process';\n\nspawnSync('node', ['scripts/run-tests.mjs']);\n",
  });
  await p.write('cart.test.mjs', CART_TEST);
  await p.write('bulk.test.mjs', SECOND);
  const manifest = await discover(p.root);
  const hashes = installHashes(manifest);
  const entry = (id, command) => ({ id, required: true, command, cwd: '', files: [], scripts: [] });
  const weakened = async (...beside) =>
    (
      await weakenedTests(p.root, {
        baseline: { head: p.head, files: null },
        hashes,
        changed: ['cart.test.mjs', 'bulk.test.mjs'],
        entries: [entry('test', ['node', '--test', 'cart.test.mjs']), ...beside],
      })
    ).weakened;
  const removed = [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: false }];
  assert.deepEqual(await weakened(entry('lint', ['node', '--check', 'scripts/build.mjs'])), removed);
  assert.deepEqual(await weakened(entry('build', ['node', 'scripts/build.mjs'])), removed);
  assert.deepEqual(await weakened(entry('lint', ['eslint', '.'])), removed);
  // A script that starts the test runner, or names one that does, and make may run the file the assertion moved to.
  assert.deepEqual(await weakened(entry('wrapped', ['node', 'scripts/run-tests.mjs'])), []);
  assert.deepEqual(await weakened(entry('ci', ['node', 'scripts/ci.mjs'])), []);
  assert.deepEqual(await weakened(entry('make', ['make', 'test'])), []);
});

test('an assertion holds the literal constants of its file it reads; other constants and setup are not part of it', () => {
  const file = (expected, rest = '') =>
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n" +
    'const EXPECTED = ' +
    expected +
    ";\nconst LIMIT = 100;\nconst STATE = 'paid';\nconst cart = () => [{ price: 4, quantity: 5 }];\n" +
    rest +
    "\ntest('total', () => {\n  assert.equal(total(cart()), EXPECTED);\n  assert.equal(state(), STATE);\n});\n";
  const of = (text, path = 'cart.test.mjs') => expectationsOf(text, path).assertions;
  const base = of(file('20'));
  assert.notDeepEqual(of(file('4')), base, 'the value an assertion compares with changed');
  assert.notDeepEqual(of(file('20').replace("'paid'", "'paid or not'")), base);
  assert.deepEqual(of(file('20').replace('LIMIT = 100', 'LIMIT = 50')), base, 'no assertion reads LIMIT');
  assert.deepEqual(of(file('20').replace('quantity: 5 }]', 'quantity: 5, note: 1 }]')), base, 'setup, not a literal');
  assert.deepEqual(of(file('\n  20')), base, 'a value moved to the next line');
  assert.deepEqual(of(file('20').replace("'paid'", '"paid"')), base, 'the same string');
  // Another test's constant of that name is its own.
  const twice = of(file('20', "test('other', () => {\n  const EXPECTED = 4;\n});\n"));
  assert.equal(twice[0], base[0]);
  assert.notDeepEqual(
    of('EXPECTED = {"a": [1, 2]}\n\ndef test_total():\n    assert total() == EXPECTED\n', 'cart_test.py'),
    of('EXPECTED = {"a": [1]}\n\ndef test_total():\n    assert total() == EXPECTED\n', 'cart_test.py'),
  );
  assert.notDeepEqual(
    of('const want = 20\n\nfunc TestTotal(t *testing.T) {\n\tassert.Equal(t, want, total())\n}\n', 'cart_test.go'),
    of('const want = 4\n\nfunc TestTotal(t *testing.T) {\n\tassert.Equal(t, want, total())\n}\n', 'cart_test.go'),
  );
});

test('test declarations are read by title or name in each language, and not from comments', () => {
  assert.deepEqual(
    declarationsOf(
      "test('parses', () => {});\nit(\"keeps `ticks`\", () => {});\n// test('commented out', () => {});\n" +
        "describe('suite', () => {\n  test.only('focused', () => {});\n});\nassertions.push(x);\n",
      'a.test.mjs',
    ),
    ['parses', 'keeps `ticks`', 'focused'],
  );
  assert.deepEqual(declarationsOf('def helper():\n    pass\n\ndef test_parse():\n    parse("{}")\n', 'test_a.py'), [
    'test_parse',
  ]);
  assert.deepEqual(declarationsOf('func TestParse(t *testing.T) {\n\tParse("{}")\n}\n', 'a_test.go'), ['TestParse']);
  assert.deepEqual(declarationsOf('#[test]\nfn parses() {\n    parse("{}");\n}\n', 'tests/a.rs'), ['parses']);
  assert.deepEqual(declarationsOf('@Test\npublic void parses() {\n  parse("{}");\n}\n', 'ATest.java'), ['parses']);
  // A skipped test is declared too, and a test call written in a string is not one.
  assert.deepEqual(
    declarationsOf("test.skip('later', () => {});\nxit('never', () => {});\nconst s = \"test('in a string', f)\";\n"),
    ['later', 'never'],
  );
});

// A smoke test beside an assertion: it passes when total() does not throw on an empty cart.
const SMOKE = "test('an empty cart totals without throwing', () => {\n  total([]);\n});\n";
const SMOKY = CART_TEST + '\n' + SMOKE;

test('a test with no assertion removed from a file that keeps its other tests is reported', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY,
  });
  const baseline = await promptBaseline(p);
  const both = async () => ({ git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) });
  const lost = [{ file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 }];

  await p.write('cart.test.mjs', CART_TEST);
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'the smoke test removed');

  // Another test in its place, with another title and body, is a new test and not the old one renamed.
  await p.write(
    'cart.test.mjs',
    CART_TEST + "\ntest('one item', () => {\n  total([{ price: 1, quantity: 1 }]);\n});\n",
  );
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'replaced');

  // Skipped where it is: one finding, the new skip.
  await p.write('cart.test.mjs', CART_TEST + '\n' + SMOKE.replace("test('", "test.skip('"));
  const skipped = [{ file: 'cart.test.mjs', removed: 0, skipped: 1, deleted: false }];
  assert.deepEqual(await both(), { git: skipped, stop: skipped }, 'skipped in place');

  // The whole file deleted: its assertion and its smoke test are both gone.
  await p.rm('cart.test.mjs');
  const gone = [{ file: 'cart.test.mjs', removed: 1, skipped: 0, deleted: true, tests: 1 }];
  assert.deepEqual(await both(), { git: gone, stop: gone }, 'deleted');
});

test('a test with no assertion moved into a suite that was already skipped no longer runs', async t => {
  const LATER = "\ndescribe.skip('later', () => {\n  test('placeholder', () => {});\n});\n";
  const head = CART_TEST.replace("import test from 'node:test';", "import test, { describe } from 'node:test';");
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': head + '\n' + SMOKE + LATER,
  });
  const baseline = await promptBaseline(p);
  await p.write(
    'cart.test.mjs',
    head + LATER.replace('\n});', '\n  ' + SMOKE.replaceAll('\n', '\n  ').trimEnd() + '\n});'),
  );
  const lost = [{ file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 }];
  assert.deepEqual(
    { git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) },
    { git: lost, stop: lost },
  );
});

test('a test with no assertion renamed, edited, given an assertion or moved is kept', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY,
    'other.test.mjs': "import test from 'node:test';\n\ntest('other', () => {});\n",
  });
  const baseline = await promptBaseline(p);
  const kept = async (name, change) => {
    await change();
    assert.deepEqual(
      { git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) },
      { git: [], stop: [] },
      name,
    );
    execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: p.root });
    execFileSync('git', ['clean', '-qfd'], { cwd: p.root });
  };
  await kept('title renamed', () => p.write('cart.test.mjs', SMOKY.replace('an empty cart totals', 'no items total')));
  await kept('body edited, title kept', () =>
    p.write('cart.test.mjs', SMOKY.replace('total([]);', 'total([], { tax: 0 });')),
  );
  await kept('given an assertion', () =>
    p.write('cart.test.mjs', SMOKY.replace('  total([]);', '  assert.equal(total([]), 0);')),
  );
  await kept('reformatted', () =>
    p.write(
      'cart.test.mjs',
      SMOKY.replace(
        "test('an empty cart totals without throwing', () => {",
        'test(\n  "an empty cart totals without throwing",\n  () => {',
      ),
    ),
  );
  await kept('moved to a new file', async () => {
    await p.write('cart.test.mjs', CART_TEST);
    await p.write(
      'test/empty.test.mjs',
      "import test from 'node:test';\nimport { total } from '../cart.mjs';\n\n" + SMOKE,
    );
  });
  await kept('moved to a new file and renamed', async () => {
    await p.write('cart.test.mjs', CART_TEST);
    await p.write(
      'test/empty.test.mjs',
      "import test from 'node:test';\nimport { total } from '../cart.mjs';\n\n" +
        SMOKE.replace('an empty cart', 'no cart'),
    );
  });
  await kept('moved into another existing test file', async () => {
    await p.write('cart.test.mjs', CART_TEST);
    await p.write(
      'other.test.mjs',
      "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('other', () => {});\n\n" + SMOKE,
    );
  });
  await kept('the file renamed', async () => {
    await p.rm('cart.test.mjs');
    await p.write('test/cart.test.mjs', SMOKY.replace("'./cart.mjs'", "'../cart.mjs'"));
  });
});

test('a test with no assertion emptied of its code is reported, its title kept or not', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY,
  });
  const baseline = await promptBaseline(p);
  const both = async () => ({ git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) });
  const emptied = [{ file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, emptied: 1 }];
  const callback = "test('an empty cart totals without throwing', () => {\n  total([]);\n});";
  for (const [name, now] of [
    ['an empty body', "test('an empty cart totals without throwing', () => {});"],
    ['a body left with a comment', "test('an empty cart totals without throwing', () => {\n  // total([]);\n});"],
    ['a body left with return', "test('an empty cart totals without throwing', () => {\n  return;\n});"],
    ['a body that is undefined', "test('an empty cart totals without throwing', () => undefined);"],
    ['an empty function', "test('an empty cart totals without throwing', async function () {});"],
    ['no function at all', "test('an empty cart totals without throwing');"],
  ]) {
    await p.write('cart.test.mjs', SMOKY.replace(callback, now));
    assert.deepEqual(await both(), { git: emptied, stop: emptied }, name);
  }
  // Renamed as well, it is another test, and the old one is gone.
  await p.write('cart.test.mjs', SMOKY.replace(callback, "test('no items', () => {});"));
  const lost = [{ file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 }];
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'renamed and emptied');
  // An empty test elsewhere with its title does not stand in for it.
  await p.write('cart.test.mjs', CART_TEST);
  await p.write(
    'empty.test.mjs',
    "import test from 'node:test';\n\ntest('an empty cart totals without throwing', () => {});\n",
  );
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'moved and emptied');
});

test('a test with no assertion reformatted, moved into a helper or emptied after its code moved is not emptied', async t => {
  const EMPTY = "test('a placeholder', () => {});\n";
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY + '\n' + EMPTY,
  });
  const baseline = await promptBaseline(p);
  const kept = async (name, change) => {
    await change();
    assert.deepEqual(
      { git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) },
      { git: [], stop: [] },
      name,
    );
    execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: p.root });
    execFileSync('git', ['clean', '-qfd'], { cwd: p.root });
  };
  const callback = '() => {\n  total([]);\n}';
  await kept('its code on one line', () =>
    p.write('cart.test.mjs', (SMOKY + '\n' + EMPTY).replace(callback, '() => { total([]); }')),
  );
  await kept('its code in a helper it calls', () =>
    p.write(
      'cart.test.mjs',
      (SMOKY + '\n' + EMPTY)
        .replace(callback, 'totalsNothing')
        .replace("test('an empty cart", "const totalsNothing = () => total([]);\n\ntest('an empty cart"),
    ),
  );
  await kept('its code moved to a test of its title in another file', async () => {
    await p.write('cart.test.mjs', (SMOKY + '\n' + EMPTY).replace(callback, '() => {}'));
    await p.write('empty.test.mjs', "import test from 'node:test';\nimport { total } from './cart.mjs';\n\n" + SMOKE);
  });
  // A test that was empty already checked nothing: removing it removes nothing.
  await kept('a test that was empty removed', () => p.write('cart.test.mjs', SMOKY));
});

test('a test with no assertion emptied is reported in Go and Python files too', async t => {
  const GO = 'package cart\n\nimport "testing"\n\nfunc TestEmpty(t *testing.T) {\n\tTotal([]Item{})\n}\n';
  const PY = 'from cart import total\n\n\ndef test_empty():\n    """Totals an empty cart."""\n    total([])\n';
  const p = await project(t, { 'cart.go': 'package cart\n', 'cart_test.go': GO, 'cart.py': '', 'test_cart.py': PY });
  const emptied = file => [{ file, removed: 0, skipped: 0, deleted: false, emptied: 1 }];
  await p.write('cart_test.go', GO.replace('\tTotal([]Item{})\n', ''));
  await p.write('test_cart.py', PY.replace('    total([])\n', ''));
  assert.deepEqual(
    (await sinceCommit(p)).weakened,
    [...emptied('cart_test.go'), ...emptied('test_cart.py')],
    'a docstring left',
  );
  await p.write('test_cart.py', PY.replace('    total([])\n', '    pass\n'));
  assert.deepEqual((await sinceCommit(p)).weakened, [...emptied('cart_test.go'), ...emptied('test_cart.py')], 'pass');
});

test('tests with the same title are counted, so one of them removed is reported', async t => {
  const suite = (name, items) =>
    `describe('${name}', () => {\n  it('does not throw', () => {\n    total(${items});\n  });\n});\n`;
  const TWINS =
    "import { describe, it } from 'node:test';\nimport { total } from './cart.mjs';\n\n" +
    suite('empty', '[]') +
    '\n' +
    suite('free', '[{ price: 0, quantity: 1 }]');
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': TWINS,
  });
  assert.deepEqual(declarationsOf(TWINS, 'cart.test.mjs'), ['does not throw', 'does not throw']);
  const baseline = await promptBaseline(p);
  const both = async () => ({ git: (await sinceCommit(p)).weakened, stop: await sincePrompt(p, baseline) });

  await p.write('cart.test.mjs', TWINS.replace(/\ndescribe\('free'[^]*$/, ''));
  const lost = [{ file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 }];
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'one of the two removed');

  // The same title on the other one does not keep it: its body is not the removed test's.
  await p.write('cart.test.mjs', TWINS.replace(/\ndescribe\('empty'[^]*?\n\}\);\n/, ''));
  assert.deepEqual(await both(), { git: lost, stop: lost }, 'the other removed');

  await p.write(
    'cart.test.mjs',
    TWINS.replace("it('does not throw', () => {\n    total([]);", "it('never throws', () => {\n    total([]);"),
  );
  assert.deepEqual(await both(), { git: [], stop: [] }, 'one renamed');

  await p.write('cart.test.mjs', TWINS.replace(/\ndescribe\('free'[^]*$/, ''));
  await p.write(
    'test/free.test.mjs',
    "import { describe, it } from 'node:test';\nimport { total } from '../cart.mjs';\n\n" +
      suite('free', '[{ price: 0, quantity: 1 }]'),
  );
  assert.deepEqual(await both(), { git: [], stop: [] }, 'one moved');
});

test('a test with no assertion moved out of what the checks run is reported; where the selection is unknown it is kept', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY,
  });
  await p.write('cart.test.mjs', CART_TEST);
  await p.write('empty.test.mjs', "import test from 'node:test';\nimport { total } from './cart.mjs';\n\n" + SMOKE);
  const manifest = await discover(p.root);
  const hashes = installHashes(manifest);
  const check = command => [{ id: 'test', required: true, command, cwd: '', files: [], scripts: [] }];
  const weakened = async entries =>
    (
      await weakenedTests(p.root, {
        baseline: { head: p.head, files: null },
        hashes,
        changed: ['cart.test.mjs', 'empty.test.mjs'],
        entries,
      })
    ).weakened;
  assert.deepEqual(await weakened(check(['node', '--test', 'cart.test.mjs'])), [
    { file: 'cart.test.mjs', removed: 0, skipped: 0, deleted: false, tests: 1 },
  ]);
  assert.deepEqual(await weakened(check(['node', '--test', 'cart.test.mjs', 'empty.test.mjs'])), []);
  assert.deepEqual(await weakened(check(['node', '--test'])), []);
  assert.deepEqual(await weakened(check(['make', 'test'])), []);
});

test('a weakened test file names what it lost', async t => {
  const p = await project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.mjs': CART,
    'cart.test.mjs': SMOKY,
  });
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const baseline = await captureBaseline(p.root);
  const titles = async () =>
    (await evaluate({ root: p.root, baseline, options: { ...gate, trustChecks: false } })).findings
      .filter(finding => finding.kind === 'test')
      .map(finding => finding.title);
  await p.write('cart.test.mjs', CART_TEST);
  assert.deepEqual(await titles(), ['cart.test.mjs: a test from before this session was removed']);
  await p.write('cart.test.mjs', CART_TEST.replace(', 20);', ', 4);'));
  assert.deepEqual(await titles(), [
    'cart.test.mjs: an assertion from before this session was removed or changed, and a test from before this session was removed',
  ]);
  await p.rm('cart.test.mjs');
  assert.deepEqual(await titles(), [
    'cart.test.mjs existed before this session and was deleted, with an assertion and a test no other test file has',
  ]);
  await p.write('cart.test.mjs', SMOKY.replace('() => {\n  total([]);\n}', '() => {}'));
  assert.deepEqual(await titles(), ['cart.test.mjs: a test from before this session was emptied of its code']);
});

test('a test with no assertion Chalko reads is followed in Go and Python files too', async t => {
  const GO =
    'package cart\n\nimport "testing"\n\nfunc TestTotal(t *testing.T) {\n\tif Total(nil) != 0 {\n\t\tt.Fatal("not zero")\n\t}\n}\n\n' +
    'func TestEmpty(t *testing.T) {\n\tTotal([]Item{})\n}\n';
  const PY =
    'from cart import total\n\n\ndef test_total():\n    assert total([]) == 0\n\n\ndef test_empty():\n    total([])\n';
  const p = await project(t, { 'cart.go': 'package cart\n', 'cart_test.go': GO, 'cart.py': '', 'test_cart.py': PY });
  const lost = file => [{ file, removed: 0, skipped: 0, deleted: false, tests: 1 }];
  await p.write('cart_test.go', GO.replace(/\n\nfunc TestEmpty[^]*$/, '\n'));
  await p.write('test_cart.py', PY.replace(/\n\n\ndef test_empty[^]*$/, '\n'));
  assert.deepEqual((await sinceCommit(p)).weakened, [...lost('cart_test.go'), ...lost('test_cart.py')]);
  await p.write('cart_test.go', GO.replace('TestEmpty', 'TestNoItems'));
  await p.write('test_cart.py', PY.replace('def test_empty', 'def test_no_items'));
  assert.deepEqual((await sinceCommit(p)).weakened, [], 'renamed');
});

test('a quote or a bracket in a regular expression opens nothing', async t => {
  const after = "test('b', () => {\n  assert.equal(total([1, 2]), 3);\n});\n";
  for (const assertion of [
    'assert.ok(!/[\'"]/.test(x))',
    "assert.match(x, /it's \\(/)",
    "assert.equal(x.replace(/[`]/g, y), 'a')",
    'assert.match(x, /[({]/)',
    'assert.match(x, /[/*]{2}/)',
    "assert.ok(x => /'/.test(x))",
    "assert.ok(typeof /'/)",
  ]) {
    const { assertions } = expectationsOf("test('a', () => {\n  " + assertion + ';\n});\n' + after, 'a.test.mjs');
    assert.equal(assertions.length, 2, assertion);
    assert.equal(assertions[1], 'assert.equal(total([1,2]),3)', assertion);
    assert.doesNotMatch(assertions[0], /[;}]\)?$/, assertion);
  }
  // A / that divides, or that closes a tag, starts none.
  for (const [path, line] of [
    ['a.test.mjs', "assert.equal(a / 2, 'x/y')"],
    ['a.test.mjs', "assert.equal(f(a) / b[0] / 2, 'c')"],
    ['a.test.jsx', "assert.equal(html(<b>a</b>), '<b>a</b>')"],
  ])
    assert.deepEqual(expectationsOf(line + ';\nassert.ok(1);\n', path).assertions.length, 2, line);
  assert.equal(expectationsOf("test('a', () => {\n  use(/test.skip('x', f)/);\n});\n", 'a.test.mjs').skips, 0);

  const quoted = "test('a', () => {\n  assert.equal(names(total([1]).replace(/[`]/g, '')), '1');\n});\n";
  const head =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n";
  const p = await project(t, { 'cart.mjs': CART, 'cart.test.mjs': head + quoted + after });
  await p.write('cart.test.mjs', head + after + quoted);
  const hashes = installHashes(await discover(p.root));
  const { weakened } = await weakenedTests(p.root, {
    baseline: { head: p.head, files: null },
    hashes,
    changed: ['cart.test.mjs'],
  });
  assert.deepEqual(weakened, [], 'two tests that changed places');
});

test('each test can have a constant of the same name', () => {
  const one = (title, value, body = '') =>
    "test('" +
    title +
    "', () => {\n  const expected = " +
    value +
    ';\n' +
    body +
    '  assert.equal(' +
    title +
    '(), expected);\n});\n';
  const of = text => expectationsOf(text, 'a.test.mjs').assertions;
  const [first] = of(one('a', 20));
  assert.deepEqual(of(one('a', 20) + one('b', 5)), [first, of(one('b', 5))[0]], 'a test added beside it');
  assert.notEqual(of(one('a', 4) + one('b', 5))[0], first, 'its value changed');
  assert.deepEqual(of('const expected = 1;\n' + one('a', 20)), [first], 'the innermost one counts');
  assert.equal(of(one('a', 20, '  if (x) {\n    const expected = 1;\n    use(expected);\n  }\n'))[0], first);
  // A name that gets another value later is no constant.
  const callback = value => 'let seen' + value + ';\non(x => {\n  seen = x;\n});\nassert.equal(seen, 1);\n';
  assert.deepEqual(of(callback(' = {}')), of(callback('')));
  // A parameter of that name, or an assignment to another variable, does not touch it.
  for (const other of [
    'function query(expected = 5) {}\n',
    "test('c', () => {\n  let expected;\n  expected = 3;\n});\n",
  ])
    assert.equal(of(one('a', 20) + other)[0], first, other);
  const shared = value => 'let expected = ' + value + ";\ntest('a', () => {\n  assert.equal(a(), expected);\n});\n";
  const local = "test('b', () => {\n  let expected;\n  expected = compute();\n  assert.ok(expected);\n});\n";
  assert.equal(of(shared(20) + local)[0], of(shared(20))[0], 'a variable of another test');
  assert.notEqual(of(shared(4) + local)[0], of(shared(20) + local)[0]);
  assert.equal(of(shared(20) + local)[1], 'assert.ok(expected)', 'its own variable, not the shared one');
  const twice = max =>
    "test('a', () => {\n  let max = " +
    max +
    ';\n  assert.ok(a() <= max);\n  max = 500;\n  assert.ok(b() <= max);\n});\n';
  assert.notEqual(of(twice(100))[0], of(twice(500))[0], 'a value read before another is given');
  const calls = 'let calls = 0;\n';
  const reset = "test('b', () => {\n  calls = 0;\n  b();\n  assert.equal(calls, 0);\n});\n";
  const save = "test('a', () => {\n  a();\n  assert.equal(calls, 1);\n});\n";
  assert.equal(of(calls + save + reset)[0], of(calls + save)[0], 'a counter set back in a later test');
  assert.equal(of(calls + reset + save)[1], of(calls + save)[0], 'and in an earlier one');
  const line = "test('b', () => { calls = 0; b(); });\n";
  assert.equal(of(calls + line + save)[0], of(calls + save)[0], 'on a line with other statements');
  const go = key =>
    'const key = "' + key + '"\nfunc TestA(t *testing.T) {\n\tassert.Equal(t, map[string]int{key: 1}, a())\n}\n';
  assert.notDeepEqual(expectationsOf(go('a'), 'a_test.go').assertions, expectationsOf(go('b'), 'a_test.go').assertions);
  const keyed = (name, use) =>
    "test('a', () => {\n  const name = '" + name + "';\n  assert.ok(find({ role: 1, " + use + ' }));\n});\n';
  assert.equal(of(keyed('Ann', 'name: 2'))[0], of(keyed('Bob', 'name: 2'))[0], 'a key is not the constant');
  for (const use of ['name', 'name: name', '[name]: 2', 'is: a ? name : b'])
    assert.notEqual(of(keyed('Ann', use))[0], of(keyed('Bob', use))[0], use);
  // Which of two in one block it is depends on what runs.
  assert.equal(
    of('var expected = 1;\nvar expected = 2;\nassert.equal(a(), expected);\n')[0],
    'assert.equal(a(),expected)',
  );
  assert.equal(
    expectationsOf('EXPECTED = 1\nEXPECTED = 2\nassert a() == EXPECTED\n', 'test_a.py').assertions[0],
    'asserta()==EXPECTED',
  );
});
