import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { exemptPattern, regressionCoverage } from '../src/project/regression.mjs';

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

const coverage = async (root, input) => {
  const manifest = await discover(root);
  return regressionCoverage(root, { manifest, hashes: installHashes(manifest), ...input });
};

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
