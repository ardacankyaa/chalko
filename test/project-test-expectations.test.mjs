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
import { expectationsOf, recordTestExpectations, weakenedTests } from '../src/project/test-expectations.mjs';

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
    ['assert.ok(ready)', 'assert.ok(path)'],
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
