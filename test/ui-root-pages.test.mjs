import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverUiTarget } from '../src/checks/ui/target.mjs';
import { parseUiConfig } from '../src/checks/ui/config.mjs';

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
  assert.match((await discoverUiTarget(root, null)).reason, /^c\.html loads build-time sources/);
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
