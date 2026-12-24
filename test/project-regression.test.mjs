import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import module from 'node:module';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { onlyDocstringsDiffer, onlyTypesDiffer } from '../src/project/behavior.mjs';
import { exemptPattern } from '../src/project/exempt-paths.mjs';
import { regressionCoverage } from '../src/project/regression.mjs';
import { recordTestExpectations } from '../src/project/test-expectations.mjs';
import { git as realGit } from '../src/platform/git.mjs';

async function gitProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-regression-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length;\n}\n');
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\ntest('total', () => total([]));\n",
  );
  return { root, base: commit() };
}

const coverage = async (root, input, run) => {
  const manifest = await discover(root);
  return regressionCoverage(root, { manifest, hashes: installHashes(manifest), ...input }, run);
};

/** Git that fails each command whose arguments a predicate names, as a Git that errors or times out does. */
const failingGit =
  (...fail) =>
  async (root, args) => {
    if (fail.some(failing => failing(args))) throw Error('injected Git failure');
    return realGit(root, args);
  };
/** A read of path's earlier version, by cat-file or show. */
const reading = path => args =>
  ['cat-file', 'show'].includes(args[0]) && args.some(arg => String(arg).endsWith(':./' + path));
const listing = args => args[0] === 'ls-tree';
const listingDeleted = args => args[0] === 'diff' && args.includes('--diff-filter=DT');

test('a comment or layout edit since the Git base needs no test', async t => {
  const { root, base } = await gitProject(t);
  await writeFile(
    join(root, 'cart.mjs'),
    '/** Counts the items. */\nexport function total(items) {\n\n    return items.length; // one each\n}\n',
  );
  const quiet = await coverage(root, { base });
  assert.equal(quiet.status, 'not_needed');
  assert.deepEqual(quiet.layoutOnly, ['cart.mjs']);
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 1;\n}\n');
  const real = await coverage(root, { base });
  assert.deepEqual(real.behavior, ['cart.mjs']);
  assert.deepEqual(real.uncovered, ['cart.mjs']);
});

const CART_TS =
  'export function total(items: any[], rate?: number): number {\n  const n = items.length as number;\n  return n * (rate ?? 1);\n}\n';
const CART_TYPED =
  "import type { Item } from './item';\n\nexport interface Options {\n  rate: number;\n}\n\n" +
  'export function total(items: readonly Item[], rate?: Options["rate"]): number {\n  const n = items.length;\n  return n * (rate ?? 1);\n}\n';
test(
  'a change to TypeScript types alone needs no test, with Git and with a prompt snapshot',
  {
    skip: typeof (/** @type {any} */ (module).stripTypeScriptTypes) !== 'function' && 'this Node.js cannot strip types',
  },
  async t => {
    const { root } = await gitProject(t);
    await writeFile(join(root, 'cart.ts'), CART_TS);
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'ts'], {
      cwd: root,
      stdio: 'pipe',
    });
    const before = await discover(root);
    const snapshot = { files: installHashes(before), behavior: before.behaviorHashes };
    const both = async text => {
      await writeFile(join(root, 'cart.ts'), text);
      const byGit = await coverage(root, { base: 'HEAD' });
      assert.deepEqual((await coverage(root, { base: 'HEAD', snapshot })).behavior, byGit.behavior, text);
      return byGit.behavior;
    };
    assert.deepEqual(await both(CART_TYPED), []);
    for (const text of [
      CART_TYPED.replace('?? 1', '?? 2'),
      CART_TYPED.replace('import type', 'import'),
      CART_TYPED + 'export enum Kind {\n  Book,\n}\n',
    ])
      assert.deepEqual(await both(text), ['cart.ts'], text);
    // A snapshot of a file changed since the commit: Git's version is not the one the session started from.
    await writeFile(join(root, 'cart.ts'), CART_TS.replace('?? 1', '?? 2'));
    const dirty = await discover(root);
    await writeFile(join(root, 'cart.ts'), CART_TYPED.replace('?? 1', '?? 2'));
    const later = { files: installHashes(dirty), behavior: dirty.behaviorHashes };
    assert.deepEqual((await coverage(root, { base: 'HEAD', snapshot: later })).behavior, ['cart.ts']);
  },
);

test('a type beside a decorator can be read at run time, so changing it is behavior', async t => {
  const { root } = await gitProject(t);
  const service =
    "@Injectable()\nexport class Cart {\n  constructor(store: Store) {}\n}\nexport const mail = 'a@b.example';\n";
  await writeFile(join(root, 'cart.ts'), service);
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'ts'], {
    cwd: root,
    stdio: 'pipe',
  });
  await writeFile(join(root, 'cart.ts'), service.replace('store: Store', 'store: Disk'));
  assert.deepEqual((await coverage(root, { base: 'HEAD' })).behavior, ['cart.ts']);
});

const TAX_PY = `"""Taxes."""

import re


class Tax(Base):
    # The rate.
    '''A tax.'''

    def rate(
        self, name: str = ":", rates={"a": 1}
    ) -> int:
        """The rate of a name.

        Never negative.
        """
        return "1" if name else 0

    async def names(self): r"""All \\names"""
`;

test('a change to Python docstrings alone needs no test, with Git and with a prompt snapshot', async t => {
  const { root } = await gitProject(t);
  await writeFile(join(root, 'tax.py'), TAX_PY);
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'py'], {
    cwd: root,
    stdio: 'pipe',
  });
  const found = await discover(root);
  const snapshot = { files: installHashes(found), behavior: found.behaviorHashes };
  await writeFile(join(root, 'tax.py'), TAX_PY.replace('Never negative.', 'Always positive.'));
  assert.deepEqual((await coverage(root, { base: 'HEAD' })).behavior, []);
  assert.deepEqual((await coverage(root, { base: 'HEAD', snapshot })).behavior, []);
  await writeFile(join(root, 'tax.py'), TAX_PY.replace('else 0', 'else 1'));
  assert.deepEqual((await coverage(root, { base: 'HEAD' })).behavior, ['tax.py']);
});

test('only a docstring that nothing reads is no behavior', () => {
  const same = (from, to, text = TAX_PY) => {
    assert.ok(text.includes(from), from);
    return onlyDocstringsDiffer(text, text.replace(from, to), 'tax.py');
  };
  for (const [from, to] of [
    ['"""Taxes."""', "'''Taxes, and\nmore.'''"],
    ["    '''A tax.'''\n", ''],
    ['The rate of a name.', 'def rate(): return "2"'],
    ['All \\names', 'Every name'],
    ['import re\n\n\nclass Tax(Base):', 'import re\n\n\nclass Tax(Base):\n    # Why.'],
  ])
    assert.equal(same(from, to), true, from);
  for (const [from, to] of [
    ['return "1"', 'return "2"'],
    ['name: str = ":"', 'name: str = ";"'],
    ['return "1" if', '"text"\n        return "1" if'],
    ['"""Taxes."""', '"Taxes." + print("x")'],
    ['Never negative.', '>>> Tax().rate("a")\n        1'],
    ['"""Taxes."""', '""">>> 1\n1"""'],
  ])
    assert.equal(same(from, to), false, from + ' -> ' + to);
  const examples = TAX_PY.replace('Never negative.', '>>> Tax().rate("a")\n        1\n\n        More.');
  assert.equal(same('More.', 'Less.', examples), true, 'text beside an example');
  assert.equal(same('  1\n', '  2\n', examples), false, 'an example');
  assert.equal(same('>>> Tax', '# >>> Tax', examples), false, 'an example commented out');
  const escaped = '"""Example:\\n>>> add(1, 2)\\n3"""\n' + TAX_PY.slice(TAX_PY.indexOf('import'));
  assert.equal(same('\\n>>> add(1, 2)\\n3', '', escaped), false, 'an example on one line of the source');
  const template = TAX_PY + 'CODE = """\ndef made():\n    "one"\n"""\n';
  assert.equal(same('"one"', '"two"', template), false, 'code in a string is no docstring');
  assert.equal(same('#!/a\n', '#!/b\n', '#!/a\n' + TAX_PY), false, 'the first line');
  for (const read of ['print(__doc__)', 'import click', 'from docopt import docopt'])
    assert.equal(same('Taxes.', 'All taxes.', TAX_PY + read + '\n'), false, read);
  assert.equal(onlyDocstringsDiffer('"a"\n', '"b"\n', 'a.js'), false);
});

test('a decorator in brackets and a constant enum carry types into the code that runs', () => {
  const service = '@(Injectable())\nexport class Cart {\n  constructor(store: Store) {}\n}\n';
  assert.equal(onlyTypesDiffer(service, service.replace('Store', 'Disk'), 'cart.ts'), false);
  const imported = "import { Injectable } from './di'\n\n" + service.replace('@(Injectable())', '@Injectable()');
  assert.equal(onlyTypesDiffer(imported, imported.replace('Store', 'Disk'), 'cart.ts'), false);
  const flag = 'declare const enum Flag { On = 1 }\nexport const enabled = Flag.On;\n';
  assert.equal(onlyTypesDiffer(flag, flag.replace('1', '2'), 'cart.ts'), false);
  const mail = "import '@scope/a';\nexport const mail: string = ' @a'; // @see b\n";
  if (/** @type {any} */ (module).stripTypeScriptTypes)
    assert.equal(
      onlyTypesDiffer(mail, mail.replace(': string', ''), 'cart.ts'),
      true,
      'an @ in a string or a comment is none',
    );
});

test('a type test such as index.test-d.ts is no behavior that needs a test', async t => {
  const { root, base } = await gitProject(t);
  await writeFile(join(root, 'index.test-d.ts'), "import { expectType } from 'tsd';\nexpectType<number>(total([]));\n");
  assert.equal((await coverage(root, { base })).status, 'not_needed');
});

test('a comment edit after the prompt snapshot needs no test', async t => {
  const { root, base } = await gitProject(t);
  // Dirty before the prompt: a real change that belongs to an earlier turn.
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length * 2;\n}\n');
  const before = await discover(root);
  const snapshot = { files: installHashes(before), behavior: before.behaviorHashes };
  await writeFile(
    join(root, 'cart.mjs'),
    '// Doubled on purpose.\nexport function total(items) {\n  return items.length * 2;\n}\n',
  );
  const result = await coverage(root, { base, snapshot });
  assert.equal(result.status, 'not_needed');
  assert.deepEqual(result.layoutOnly, ['cart.mjs']);
  // A snapshot without behavior hashes cannot tell, so the edit counts.
  assert.deepEqual((await coverage(root, { base, snapshot: { files: snapshot.files } })).behavior, ['cart.mjs']);
});

test('a test edited only in its comments is no evidence for a behavior change', async t => {
  const { root, base } = await gitProject(t);
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 1;\n}\n');
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\n// covers total\ntest('total', () => total([]));\n",
  );
  const result = await coverage(root, { base });
  assert.deepEqual(result.tests, []);
  assert.deepEqual(result.uncovered, ['cart.mjs']);
  await writeFile(
    join(root, 'cart.test.mjs'),
    "import test from 'node:test';\nimport { total } from './cart.mjs';\ntest('total', () => total([1]));\n",
  );
  assert.equal((await coverage(root, { base })).status, 'covered');
});

const TESTS =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
  "test('counts the items', () => {\n  assert.equal(total([1, 2]), 2);\n});\n\n" +
  "test('an empty cart', () => {\n  assert.equal(total([]), 0);\n});\n";

/** The project with its tests committed, the evidence each change gives from Git and from a prompt snapshot. */
async function evidenceProject(t, tests = TESTS) {
  const { root } = await gitProject(t);
  await writeFile(join(root, 'cart.test.mjs'), tests);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'tests'], {
    cwd: root,
  });
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
  const before = await discover(root);
  const snapshot = {
    files: installHashes(before),
    behavior: before.behaviorHashes,
    tests: await recordTestExpectations(root, before),
  };
  const reset = () => {
    execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: root });
    execFileSync('git', ['clean', '-qfd'], { cwd: root });
  };
  /** The test files that count as evidence for the change, by Git and by a snapshot, and the ones that keep tests only. */
  const evidence = async (change, recorded = snapshot, run = undefined) => {
    await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 0;\n}\n');
    await change();
    const results = [await coverage(root, { base }, run), await coverage(root, { base, snapshot: recorded }, run)];
    reset();
    return results.map(result => ({
      status: result.status,
      tests: result.tests,
      preserved: result.preserved,
      ...(result.undecided?.length ? { undecided: result.undecided, uncompared: result.uncompared } : {}),
    }));
  };
  return { root, evidence, snapshot };
}

test('a test file changed only by renaming, reordering, moving or deleting tests is no evidence for a behavior change', async t => {
  const { root, evidence } = await evidenceProject(t);
  const none = test => [
    { status: 'missing', tests: [], preserved: [test] },
    { status: 'missing', tests: [], preserved: [test] },
  ];
  const write = text => () => writeFile(join(root, 'cart.test.mjs'), text);
  assert.deepEqual(
    await evidence(write(TESTS.replace("test('counts the items'", "test('counts every item'"))),
    none('cart.test.mjs'),
    'a title renamed',
  );
  assert.deepEqual(
    await evidence(write(TESTS.replace(/\n\ntest\('an empty cart'[^]*$/, '\n'))),
    none('cart.test.mjs'),
    'a test deleted',
  );
  assert.deepEqual(
    await evidence(write(TESTS.replace('  assert.equal(total([]), 0);\n', ''))),
    none('cart.test.mjs'),
    'an assertion line deleted',
  );
  const [head, first, second] = TESTS.split(/\n\n(?=test)/);
  assert.deepEqual(
    await evidence(write([head, second.trimEnd(), first].join('\n\n') + '\n')),
    none('cart.test.mjs'),
    'tests reordered',
  );
  assert.deepEqual(
    await evidence(write(TESTS + "\ntest('counts again', () => {\n  assert.equal(total([1, 2]), 2);\n});\n")),
    none('cart.test.mjs'),
    'a test copied under a new title',
  );
  assert.deepEqual(
    await evidence(async () => {
      await rm(join(root, 'cart.test.mjs'));
      await mkdir(join(root, 'test'));
      await writeFile(join(root, 'test/cart.test.mjs'), TESTS.replace("'./cart.mjs'", "'../cart.mjs'"));
    }),
    none('test/cart.test.mjs'),
    'the file moved, its import following it',
  );
});

// A smoke test with two calls on one line, and the assertions of TESTS each on the line of its test.
const SMOKE_TEST =
  "import test from 'node:test';\nimport { total } from './cart.mjs';\n\n" +
  "test('totals without throwing', () => {\n  total([1, 2]); total([]);\n});\n";
const FLAT_TESTS = TESTS.replace(/\(\) => \{\n {2}([^\n]*)\n\}\);/g, '() => { $1 });');

test('code deleted within a line, a test emptied or a title change that reflows a test is no evidence', async t => {
  const smoke = await evidenceProject(t, SMOKE_TEST);
  const none = [
    { status: 'missing', tests: [], preserved: ['cart.test.mjs'] },
    { status: 'missing', tests: [], preserved: ['cart.test.mjs'] },
  ];
  const write = (root, text) => () => writeFile(join(root, 'cart.test.mjs'), text);
  for (const [name, text] of [
    ['the second call on the line removed', SMOKE_TEST.replace(' total([]);', '')],
    ['the first call on the line removed', SMOKE_TEST.replace('total([1, 2]); ', '')],
    ['an item of an input removed', SMOKE_TEST.replace('[1, 2]', '[1]')],
    ['the test emptied', SMOKE_TEST.replace('() => {\n  total([1, 2]); total([]);\n}', '() => {}')],
    ['the test left with a comment', SMOKE_TEST.replace('total([1, 2]); total([]);', '// total([]);')],
    [
      'renamed, its calls put on lines of their own',
      SMOKE_TEST.replace("'totals without throwing'", "'never throws'").replace(
        'total([1, 2]); total([]);',
        'total([1, 2]);\n  total([]);',
      ),
    ],
    [
      'reformatted without semicolons, in double quotes',
      SMOKE_TEST.replace('; total', '\n  total').replaceAll(';\n', '\n').replaceAll("'", '"'),
    ],
  ])
    assert.deepEqual(await smoke.evidence(write(smoke.root, text)), none, name);

  const flat = await evidenceProject(t, FLAT_TESTS);
  assert.match(FLAT_TESTS, /test\('an empty cart', \(\) => \{ assert\.equal\(total\(\[\]\), 0\); \}\);/);
  assert.deepEqual(
    await flat.evidence(write(flat.root, TESTS.replace("test('counts the items'", "test('counts every item'"))),
    none,
    'a test renamed and reflowed onto lines of its own',
  );
  const lines = await evidenceProject(t);
  assert.deepEqual(
    await lines.evidence(write(lines.root, FLAT_TESTS.replace("test('an empty cart'", "test('no items'"))),
    none,
    'a test renamed and reflowed onto one line',
  );
});

test('code a test file did not have is evidence, beside other code on its line or reflowed with it', async t => {
  const smoke = await evidenceProject(t, SMOKE_TEST);
  const counted = [
    { status: 'covered', tests: ['cart.test.mjs'], preserved: [] },
    { status: 'covered', tests: ['cart.test.mjs'], preserved: [] },
  ];
  const write = (root, text) => () => writeFile(join(root, 'cart.test.mjs'), text);
  for (const [name, text] of [
    ['a call added beside the others', SMOKE_TEST.replace('total([]);', 'total([]); total([3]);')],
    ['an input changed', SMOKE_TEST.replace('[1, 2]', '[1, 3]')],
    // Cut down from a call that stays, it is a call with another input.
    ['a smaller input beside the one it came from', SMOKE_TEST.replace('total([]);', 'total([]); total([1]);')],
    [
      'renamed and reflowed, with a new input',
      SMOKE_TEST.replace("'totals without throwing'", "'never throws'").replace(
        'total([1, 2]); total([]);',
        'total([1, 2]);\n  total([]);\n  total([0]);',
      ),
    ],
  ])
    assert.deepEqual(await smoke.evidence(write(smoke.root, text)), counted, name);

  // A new test of tokens the file already has, in a new order, checks a new case.
  const tests = await evidenceProject(t);
  assert.deepEqual(
    await tests.evidence(
      write(tests.root, TESTS + "\ntest('one of two', () => {\n  assert.equal(total([2]), 1);\n});\n"),
    ),
    counted,
    'a new case of known tokens',
  );
  const flat = await evidenceProject(t, FLAT_TESTS);
  assert.deepEqual(
    await flat.evidence(
      write(flat.root, TESTS.replace('total([]), 0);\n', 'total([]), 0);\n  assert.equal(total([0]), 1);\n')),
    ),
    counted,
    'reflowed and given an assertion',
  );
});

// A smoke test that makes the same call twice, and another test.
const REPEAT_TEST =
  "import test from 'node:test';\nimport { total } from './cart.mjs';\n\n" +
  "test('repeat', () => {\n  total([1, 2]);\n  total([1, 2]);\n});\n\n" +
  "test('empty', () => {\n  total([]);\n});\n";
const OTHER_TEST = call =>
  "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('again', () => {\n  " + call + '\n});\n';

test('one of two copies of a statement cut down, removed, reordered or moved is no evidence', async t => {
  const { root, evidence } = await evidenceProject(t, REPEAT_TEST);
  const none = (...files) => [
    { status: 'missing', tests: [], preserved: files },
    { status: 'missing', tests: [], preserved: files },
  ];
  const write = text => () => writeFile(join(root, 'cart.test.mjs'), text);
  const ONE_REMOVED = REPEAT_TEST.replace('  total([1, 2]);\n', '');
  for (const [name, text] of [
    ['the first of two calls cut down', REPEAT_TEST.replace('total([1, 2]);', 'total([1]);')],
    ['the second of two calls cut down', REPEAT_TEST.replace('  total([1, 2]);\n});', '  total([1]);\n});')],
    ['both calls cut down', REPEAT_TEST.replaceAll('[1, 2]', '[1]')],
    [
      'one of two calls cut down, the other put on its line',
      REPEAT_TEST.replace('total([1, 2]);\n  total([1, 2]);', 'total([1]); total([1, 2]);'),
    ],
    ['one of two calls removed', ONE_REMOVED],
    [
      'one of two calls moved into another test',
      ONE_REMOVED.replace('  total([]);\n', '  total([]);\n  total([1, 2]);\n'),
    ],
    [
      'one of two calls moved into another test and cut down',
      ONE_REMOVED.replace('  total([]);\n', '  total([]);\n  total([2]);\n'),
    ],
    [
      'the tests reordered',
      REPEAT_TEST.replace(/^([^]*?\n\n)(test\('repeat'[^]*?\n\n)(test\('empty'[^]*)$/, '$1$3\n$2').trimEnd() + '\n',
    ],
  ])
    assert.deepEqual(await evidence(write(text)), none('cart.test.mjs'), name);
  for (const [name, call] of [
    ['one of two calls moved to another test file', 'total([1, 2]);'],
    ['one of two calls cut down in another test file', 'total([1]);'],
  ])
    assert.deepEqual(
      await evidence(async () => {
        await writeFile(join(root, 'cart.test.mjs'), ONE_REMOVED);
        await writeFile(join(root, 'other.test.mjs'), OTHER_TEST(call));
      }),
      none('cart.test.mjs', 'other.test.mjs'),
      name,
    );
});

test('a shorter call beside the calls it came from is evidence, however many copies of them stay', async t => {
  const counted = file => [
    { status: 'covered', tests: [file], preserved: [] },
    { status: 'covered', tests: [file], preserved: [] },
  ];
  const repeat = await evidenceProject(t, REPEAT_TEST);
  const write = (root, text) => () => writeFile(join(root, 'cart.test.mjs'), text);
  for (const [name, text] of [
    [
      'a shorter call beside two that stay',
      REPEAT_TEST.replace('  total([1, 2]);\n});', '  total([1, 2]);\n  total([1]);\n});'),
    ],
    [
      'a copy and a shorter call beside two that stay',
      REPEAT_TEST.replace('  total([1, 2]);\n});', '  total([1, 2]);\n  total([1, 2]);\n  total([1]);\n});'),
    ],
  ])
    assert.deepEqual(await repeat.evidence(write(repeat.root, text)), counted('cart.test.mjs'), name);
  assert.deepEqual(
    await repeat.evidence(() => writeFile(join(repeat.root, 'other.test.mjs'), OTHER_TEST('total([1]);'))),
    counted('other.test.mjs'),
    'a shorter call in a new test file, the two it came from left where they are',
  );
  const ONCE = REPEAT_TEST.replace('  total([1, 2]);\n', '');
  const once = await evidenceProject(t, ONCE);
  assert.deepEqual(
    await once.evidence(write(once.root, ONCE.replace('  total([1, 2]);\n', '  total([1, 2]);\n  total([1]);\n'))),
    counted('cart.test.mjs'),
    'a shorter call beside the one call it came from',
  );
});

// Calls of many digits each, in a seeded order: a call cut down is found among the calls the file had only after reading many
// others, so comparing every call of the file needs more than the matching budget.
const DIGIT_ROWS = (() => {
  let seed = 7;
  const digit = () => (seed = (seed * 48271) % 2147483647) % 10;
  return Array.from({ length: 500 }, () => Array.from({ length: 100 }, digit));
})();
const MANY_CALLS = rows =>
  "import test from 'node:test';\nimport { total } from './cart.mjs';\n\ntest('many totals', () => {\n" +
  rows.map(row => '  total([' + row.join(', ') + ']);\n').join('') +
  '});\n';

test('a test file that cannot be compared within the matching budget is no evidence, unless it has code no file had', async t => {
  const { root, evidence } = await evidenceProject(t, MANY_CALLS(DIGIT_ROWS));
  const write = text => () => writeFile(join(root, 'cart.test.mjs'), text);
  const cut = DIGIT_ROWS.map(row => row.slice(1));
  const undecided = {
    status: 'missing',
    tests: [],
    preserved: [],
    undecided: ['cart.mjs'],
    uncompared: [{ file: 'cart.test.mjs', reason: 'budget' }],
  };
  assert.deepEqual(await evidence(write(MANY_CALLS(cut))), [undecided, undecided], 'a digit cut from every call');
  const counted = { status: 'covered', tests: ['cart.test.mjs'], preserved: [] };
  assert.deepEqual(
    await evidence(write(MANY_CALLS([...cut, [42]]))),
    [counted, counted],
    'a digit cut from every call and a call of a number no call had added last',
  );
});

test('a test file that adds code it did not have is evidence, a renamed test included', async t => {
  const { root, evidence } = await evidenceProject(t);
  const counted = test => [
    { status: 'covered', tests: [test], preserved: [] },
    { status: 'covered', tests: [test], preserved: [] },
  ];
  const write = text => () => writeFile(join(root, 'cart.test.mjs'), text);
  assert.deepEqual(
    await evidence(write(TESTS.replace('0);\n});', '0);\n  assert.equal(total([0]), 1);\n});'))),
    counted('cart.test.mjs'),
    'an assertion added to an existing test',
  );
  assert.deepEqual(
    await evidence(write(TESTS.replace('total([1, 2]), 2', 'total([1, 2, 3]), 3'))),
    counted('cart.test.mjs'),
    'an input and its expectation changed',
  );
  assert.deepEqual(
    await evidence(
      write(
        TESTS.replace("test('an empty cart'", "test('no items'").replace(
          '0);\n});',
          '0);\n  assert.equal(total([0]), 1);\n});',
        ),
      ),
    ),
    counted('cart.test.mjs'),
    'a test renamed and given an assertion',
  );
  assert.deepEqual(
    await evidence(async () => {
      await rm(join(root, 'cart.test.mjs'));
      await mkdir(join(root, 'test'));
      await writeFile(
        join(root, 'test/cart.test.mjs'),
        TESTS.replace("'./cart.mjs'", "'../cart.mjs'") + "\ntest('one', () => {\n  assert.equal(total([7]), 1);\n});\n",
      );
    }),
    counted('test/cart.test.mjs'),
    'the file moved with a new test',
  );
  assert.deepEqual(
    await evidence(() =>
      writeFile(
        join(root, 'one.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\ntest('one', () => {\n  assert.equal(total([7]), 1);\n});\n",
      ),
    ),
    counted('one.test.mjs'),
    'a new test file',
  );
});

test('a snapshot whose test record lacks the statements of a file reads its earlier version from Git', async t => {
  const { root, evidence, snapshot } = await evidenceProject(t);
  const renamed = () =>
    writeFile(join(root, 'cart.test.mjs'), TESTS.replace("test('counts the items'", "test('counts every item'"));
  const [, fromSnapshot] = await evidence(renamed, { ...snapshot, tests: { ...snapshot.tests, format: 6 } });
  assert.deepEqual(fromSnapshot, { status: 'missing', tests: [], preserved: ['cart.test.mjs'] });
  // A record of format 7 kept a statement once however many times it occurred.
  const [, fromEarlierBuild] = await evidence(renamed, { ...snapshot, tests: { ...snapshot.tests, format: 7 } });
  assert.deepEqual(fromEarlierBuild, { status: 'missing', tests: [], preserved: ['cart.test.mjs'] });
});

test('a test file whose earlier version Git fails to read is no evidence, while one Git confirms is new counts', async t => {
  const { root, evidence, snapshot } = await evidenceProject(t);
  const preserved = { status: 'missing', tests: [], preserved: ['cart.test.mjs'] };
  const undecided = file => ({
    status: 'missing',
    tests: [],
    preserved: [],
    undecided: ['cart.mjs'],
    uncompared: [{ file, reason: 'unread' }],
  });
  const renamed = () =>
    writeFile(join(root, 'cart.test.mjs'), TESTS.replace("test('counts the items'", "test('counts every item'"));
  assert.deepEqual(await evidence(renamed), [preserved, preserved], 'Git reads it');
  // The snapshot holds the statements, so it needs no Git read.
  assert.deepEqual(
    await evidence(renamed, snapshot, failingGit(reading('cart.test.mjs'))),
    [undecided('cart.test.mjs'), preserved],
    'Git fails to read it',
  );
  assert.deepEqual(
    await evidence(renamed, snapshot, failingGit(reading('cart.test.mjs'), listing)),
    [undecided('cart.test.mjs'), preserved],
    'Git fails to read it or list the commit',
  );

  const added = () =>
    writeFile(
      join(root, 'one.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\ntest('one', () => {\n  assert.equal(total([7]), 1);\n});\n",
    );
  const counted = { status: 'covered', tests: ['one.test.mjs'], preserved: [] };
  assert.deepEqual(await evidence(added), [counted, counted], 'a new test file');
  assert.deepEqual(
    await evidence(added, snapshot, failingGit(reading('one.test.mjs'))),
    [counted, counted],
    'a new test file whose read fails as it would anyway',
  );
  assert.deepEqual(
    await evidence(added, snapshot, failingGit(reading('one.test.mjs'), listing)),
    [undecided('one.test.mjs'), counted],
    'a new test file Git cannot confirm is new',
  );

  // A moved file is compared with the file it came from: without that file's earlier version, its code cannot be told old.
  const moved = async () => {
    await rm(join(root, 'cart.test.mjs'));
    await mkdir(join(root, 'test'));
    await writeFile(join(root, 'test/cart.test.mjs'), TESTS.replace("'./cart.mjs'", "'../cart.mjs'"));
  };
  const kept = { status: 'missing', tests: [], preserved: ['test/cart.test.mjs'] };
  assert.deepEqual(await evidence(moved), [kept, kept], 'the file moved');
  assert.deepEqual(
    await evidence(moved, snapshot, failingGit(reading('cart.test.mjs'))),
    [undecided('test/cart.test.mjs'), kept],
    'the file moved, Git failing to read where it was',
  );
  assert.deepEqual(
    await evidence(moved, snapshot, failingGit(listingDeleted)),
    [undecided('test/cart.test.mjs'), kept],
    'the file moved, Git failing to list deleted files',
  );
});

test('a test file whose earlier version cannot be read is no evidence, and the behavior file is undecided', async t => {
  const { root, snapshot } = await evidenceProject(t);
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 0;\n}\n');
  await writeFile(join(root, 'cart.test.mjs'), TESTS.replace('0);\n});', '0);\n  assert.equal(total([0]), 1);\n});'));
  // No Git commit to read it from, and a record of another format.
  const result = await coverage(root, { snapshot: { ...snapshot, tests: { ...snapshot.tests, format: 6 } } });
  assert.deepEqual(
    { status: result.status, tests: result.tests, undecided: result.undecided, uncompared: result.uncompared },
    {
      status: 'missing',
      tests: [],
      undecided: ['cart.mjs'],
      uncompared: [{ file: 'cart.test.mjs', reason: 'unread' }],
    },
  );
  assert.deepEqual(result.uncovered, [], 'it is not reported as having no test');
});

test('a test under checks/added counts only when a check runs it', async t => {
  const { root } = await gitProject(t);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'p', scripts: { test: 'node --test cart.test.mjs' } }),
  );
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'name the test'], {
    cwd: root,
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
  await writeFile(join(root, 'cart.mjs'), 'export function total(items) {\n  return items.length + 1;\n}\n');
  await mkdir(join(root, 'checks/added'), { recursive: true });
  await writeFile(
    join(root, 'checks/added/total.test.mjs'),
    "import test from 'node:test';\nimport { total } from '../../cart.mjs';\ntest('one more', () => total([]));\n",
  );
  const result = await coverage(root, { base: head });
  assert.deepEqual([...(result.uncovered ?? []), ...(result.notRun ?? [])], ['cart.mjs'], JSON.stringify(result));
});

test('a file whose tests no required check runs names only its own tests, and whether the selection could be read', async t => {
  const { root } = await gitProject(t);
  const write = (path, text) => writeFile(join(root, path), text);
  const uses = (name, file) =>
    "import test from 'node:test';\nimport { " +
    name +
    " } from './" +
    file +
    "';\ntest('" +
    name +
    "', () => " +
    name +
    '(1));\n';
  await write('package.json', JSON.stringify({ name: 'p', scripts: { test: 'node --test cart.test.mjs' } }));
  for (const name of ['tax', 'fee', 'ship'])
    await write(name + '.mjs', 'export function ' + name + '(n) {\n  return n;\n}\n');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('add', '.');
  git('commit', '-qm', 'more files');
  const head = git('rev-parse', 'HEAD').toString().trim();
  // cart.mjs has a test the check runs, tax.mjs two and fee.mjs one that it does not, and ship.mjs none.
  for (const name of ['tax', 'fee', 'ship'])
    await write(name + '.mjs', 'export function ' + name + '(n) {\n  return n + 1;\n}\n');
  await write('cart.mjs', 'export function total(items) {\n  return items.length + 1;\n}\n');
  await write(
    'cart.test.mjs',
    "import test from 'node:test';\nimport { total } from './cart.mjs';\ntest('total', () => total([1]));\n",
  );
  await write('tax.test.mjs', uses('tax', 'tax.mjs'));
  await write('tax-more.test.mjs', uses('tax', 'tax.mjs') + "test('more', () => tax(2));\n");
  await write('fee.test.mjs', uses('fee', 'fee.mjs'));
  const told = ({ covered, uncovered, notRun, notRunTests, runs }) => ({
    covered,
    uncovered,
    notRun,
    notRunTests,
    unknownTests: runs?.unknownTests,
  });
  assert.deepEqual(told(await coverage(root, { base: head })), {
    covered: ['cart.mjs'],
    uncovered: ['ship.mjs'],
    notRun: ['fee.mjs', 'tax.mjs'],
    notRunTests: { 'fee.mjs': ['fee.test.mjs'], 'tax.mjs': ['tax-more.test.mjs', 'tax.test.mjs'] },
    unknownTests: false,
  });
  // A script that chooses its own tests may run any of them: Chalko cannot tell, and says so.
  await mkdir(join(root, 'scripts'));
  await write(
    'scripts/run-tests.mjs',
    "import { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['--test']);\n",
  );
  await write('package.json', JSON.stringify({ name: 'p', scripts: { test: 'node scripts/run-tests.mjs' } }));
  assert.deepEqual(told(await coverage(root, { base: head })), {
    covered: [],
    uncovered: ['ship.mjs'],
    notRun: ['cart.mjs', 'fee.mjs', 'tax.mjs'],
    notRunTests: {
      'cart.mjs': ['cart.test.mjs'],
      'fee.mjs': ['fee.test.mjs'],
      'tax.mjs': ['tax-more.test.mjs', 'tax.test.mjs'],
    },
    unknownTests: true,
  });
});

test("every changed behavior file needs a test that imports or names it, or a person's exemption", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-regression-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  const write = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await write('README.md', '# app\n');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').toString().trim();
  const coverage = () => regressionCoverage(root, { base });

  // One test file must not cover three behavior files while one changed screen has no test.
  await write('src/domain/lists.ts', 'export const total=1;\n');
  await write('src/domain/labels.ts', 'export const label="x";\n');
  await write('app/(tabs)/categories.tsx', 'export default function C(){}\n');
  await write('test/lists.test.ts', 'import {total} from "@/domain/lists";\n');
  let c = await coverage();
  assert.equal(c.status, 'missing');
  assert.deepEqual(c.covered, ['src/domain/lists.ts']);
  assert.deepEqual(c.uncovered, ['app/(tabs)/categories.tsx', 'src/domain/labels.ts']);
  await write('test/labels.test.ts', 'const target = new URL("../src/domain/labels.ts", import.meta.url);\n');
  c = await coverage();
  assert.deepEqual(c.uncovered, ['app/(tabs)/categories.tsx'], 'naming the module path counts');

  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: ['app/**/*.tsx'] } }));
  c = await coverage();
  assert.equal(c.status, 'covered');
  assert.deepEqual(c.exempt, ['app/(tabs)/categories.tsx']);
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: ['**/*.ts', '**/*.tsx'] } }));
  assert.equal((await coverage()).status, 'not_needed', 'every behavior file exempt');
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: 'app' } }));
  c = await coverage();
  assert.equal(c.status, 'unknown', 'a malformed list leaves the rule not evaluated, never met');
  assert.match(c.reason, /regressionTests\.exempt/);
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exclude: ['app/**'] } }));
  c = await coverage();
  assert.equal(c.status, 'unknown', 'an unknown key under regressionTests is refused, not ignored');
  assert.match(c.reason, /only key is exempt/);
  await write('chalko.config.json', '{}');

  // Python module paths, Go package directories and Java class names.
  await write('pkg/billing.py', 'def total(): pass\n');
  await write('pkg/tax/__init__.py', 'RATE=1\n');
  await write('svc/run.go', 'package svc\n');
  await write('lib/Parser.java', 'class Parser {}\n');
  await write('tests/test_billing.py', 'from pkg import billing\nfrom pkg.tax import RATE\n');
  await write('svc/run_test.go', 'package svc\n');
  await write('test/ParserTest.java', 'class ParserTest { Parser p; }\n');
  c = await coverage();
  for (const f of ['pkg/billing.py', 'pkg/tax/__init__.py', 'svc/run.go', 'lib/Parser.java'])
    assert.ok(c.covered.includes(f), f + ' ' + JSON.stringify(c));
  await write('lib/Lexer.java', 'class Lexer {}\n');
  await write('other/helper.py', 'x=1\n');
  c = await coverage();
  assert.deepEqual(
    c.uncovered,
    ['app/(tabs)/categories.tsx', 'lib/Lexer.java', 'other/helper.py'],
    'an unrelated test does not cover a file it never names',
  );
});

test('exemption globs: ** crosses folders, * and ? stay within one segment, other characters are literal', () => {
  assert.equal(exemptPattern('app/**/*.tsx').test('app/x.tsx'), true);
  assert.equal(exemptPattern('app/**/*.tsx').test('app/a/b/x.tsx'), true);
  assert.equal(exemptPattern('app/*.tsx').test('app/a/x.tsx'), false);
  assert.equal(exemptPattern('src/a?.ts').test('src/ab.ts'), true);
  assert.equal(exemptPattern('src/a?.ts').test('src/a/.ts'), false);
  assert.equal(exemptPattern('a.b').test('axb'), false);
});
