import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverUiTarget, parseUiConfig } from '../scripts/chalko/ui-check.mjs';
import { testScriptCoverage, unrunTestScripts } from '../scripts/chalko/repository.mjs';

const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-gaps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const put = (root, files) => Promise.all(Object.entries(files).map(([f, c]) => writeFile(join(root, f), c)));

test('a standalone page saved under another name is still a rendered UI target', async t => {
  const root = await dir(t);
  await put(root, { 'kahve-zinciri-2026-strateji-raporu.html': '<h1>Rapor</h1>', 'notes.md': '# x' });
  assert.deepEqual(await discoverUiTarget(root, null), {
    kind: 'static',
    dir: root,
    routes: ['/kahve-zinciri-2026-strateji-raporu.html'],
  });
});

test('several root pages are each a route; too many or build-time pages need configuration', async t => {
  const root = await dir(t);
  await put(root, { 'b.htm': '<p>b</p>', 'a.html': '<p>a</p>', '.hidden.html': '<p>h</p>', 'secret.html': '<p>s</p>' });
  assert.deepEqual((await discoverUiTarget(root, null)).routes, ['/a.html', '/b.htm']);
  await put(root, { 'c.html': '<script src="/main.tsx"></script>' });
  assert.match((await discoverUiTarget(root, null)).reason, /^c\.html references build-time sources/);
  await put(root, { 'c.html': '<p>c</p>', 'd.html': '<p>d</p>', 'e.html': '<p>e</p>' });
  const many = await discoverUiTarget(root, null);
  assert.equal(many.kind, 'none');
  assert.match(many.reason, /^5 root HTML files and no index\.html .*set ui\.routes/);
  assert.equal((await discoverUiTarget(root, false)).kind, 'none');
});

test('configured routes are checked without an index.html; index.html still wins when present', async t => {
  const root = await dir(t);
  await put(root, { 'report.html': '<p>r</p>' });
  assert.deepEqual(await discoverUiTarget(root, parseUiConfig({ routes: ['/report.html'] })), {
    kind: 'static',
    dir: root,
    routes: ['/report.html'],
  });
  assert.match((await discoverUiTarget(root, parseUiConfig({ static: '.' }))).reason, /no index\.html/);
  await put(root, { 'index.html': '<p>i</p>' });
  assert.deepEqual((await discoverUiTarget(root, null)).routes, ['/']);
});

const pkg = (root, scripts) => writeFile(join(root, 'package.json'), JSON.stringify({ scripts }));
const npmRun = name => ({ id: name, command: ['npm', '--ignore-scripts', 'run', name] });

test('test scripts whose files the required test script already runs are not reported as a coverage gap', async t => {
  const root = await dir(t);
  const base = 'node --import ./test/support/isolate.mjs --test --test-concurrency=4 ';
  await pkg(root, {
    test: base + '"test/**/*.test.mjs"',
    'test:unit':
      'node --import ./test/support/isolate.mjs --import ./test/support/no-browser.mjs --test --test-concurrency=4 "test/*.test.mjs"',
    'test:e2e': base + '"test/e2e/**/*.test.mjs"',
  });
  assert.deepEqual(await testScriptCoverage(root, [npmRun('test')]), {
    unrun: [],
    covered: [
      { script: 'test:e2e', by: 'test' },
      { script: 'test:unit', by: 'test' },
    ],
  });
  assert.deepEqual(await unrunTestScripts(root, [npmRun('test')]), []);
  // Without a required check that runs `test`, both remain a gap.
  assert.deepEqual(await unrunTestScripts(root, []), ['test', 'test:e2e', 'test:unit']);
});

test('only provable inclusion narrows the coverage gap', async t => {
  const root = await dir(t);
  await pkg(root, {
    test: 'node --test "test/*.test.mjs"',
    'test:deep': 'node --test "test/**/*.test.mjs"', // wider than the required run
    'test:native': 'CHALKO_NATIVE=1 node --test "test/*.test.mjs"', // environment changes behavior
    'test:only': 'node --test --test-only "test/*.test.mjs"', // different flag
    'test:jest': 'jest "test/*.test.mjs"', // different program
    'test:chain': 'node --test "test/*.test.mjs" && node smoke.mjs', // shell operator
    'test:other': 'node --test "spec/*.test.mjs"', // other directory
    'test:same': 'node --test test/*.test.mjs',
  });
  const { unrun, covered } = await testScriptCoverage(root, [npmRun('test')]);
  assert.deepEqual(covered, [{ script: 'test:same', by: 'test' }]);
  assert.deepEqual(unrun, ['test:chain', 'test:deep', 'test:jest', 'test:native', 'test:only', 'test:other']);
  // A required run that narrows the selection covers nothing.
  await pkg(root, {
    test: 'node --test --test-name-pattern=fast "test/**/*.test.mjs"',
    'test:unit': 'node --test "test/*.test.mjs"',
  });
  assert.deepEqual(await unrunTestScripts(root, [npmRun('test')]), ['test:unit']);
});
