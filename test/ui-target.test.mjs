import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUiConfig } from '../src/checks/ui/config.mjs';
import { builtInUiCheck, runUiCheck, UI_CHECK_SCRIPT } from '../src/checks/ui/run.mjs';
import { discoverUiTarget, resolveStaticFile } from '../src/checks/ui/target.mjs';
import { discover } from '../src/project/discovery.mjs';
import { validatorInventory } from '../src/project/validators.mjs';

async function project(t, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ui-target-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
const page = '<!doctype html><title>x</title><p>hi</p>';

test('without config, a root page or a framework dependency is what renders', async t => {
  const site = await project(t, { 'index.html': page });
  assert.deepEqual(await discoverUiTarget(site, null), { kind: 'static', dir: site, routes: ['/'] });
  const pages = await project(t, { 'report.html': page, 'b.html': page });
  assert.deepEqual((await discoverUiTarget(pages, null)).routes, ['/b.html', '/report.html']);
  const many = await project(t, Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(name => [name + '.html', page])));
  assert.match((await discoverUiTarget(many, null)).reason, /5 root HTML files.*ui\.routes/);
  const built = await project(t, { 'index.html': '<script type="module" src="/src/main.tsx"></script>' });
  assert.match((await discoverUiTarget(built, null)).reason, /build-time sources \(\/src\/main\.tsx\)/);
  const vite = await project(t, { 'package.json': JSON.stringify({ devDependencies: { vite: '^6' } }) });
  assert.match(
    (await discoverUiTarget(vite, null)).reason,
    /lists vite but node_modules\/vite\/bin\/vite\.js is not installed/,
  );
  await mkdir(join(vite, 'node_modules/vite/bin'), { recursive: true });
  await writeFile(join(vite, 'node_modules/vite/bin/vite.js'), '');
  const server = await discoverUiTarget(vite, null);
  assert.equal(server.kind, 'server');
  assert.equal(server.freePort, true);
  assert.ok(server.start.includes('{port}'));
  assert.equal((await discoverUiTarget(await project(t), null)).kind, 'none');
  assert.match((await discoverUiTarget(await project(t, { 'index.html': page }), false)).reason, /ui is false/);
});

test('a configured url or static folder decides the target', async t => {
  const root = await project(t, { 'dist/index.html': page });
  const target = await discoverUiTarget(
    root,
    parseUiConfig({ url: 'http://127.0.0.1:5173/app', start: ['npm', 'run', 'dev'], routes: ['/app', '/app/cart'] }),
  );
  assert.deepEqual(
    { kind: target.kind, origin: target.origin, readyPath: target.readyPath, routes: target.routes },
    { kind: 'server', origin: 'http://127.0.0.1:5173', readyPath: '/app', routes: ['/app', '/app/cart'] },
  );
  assert.equal((await discoverUiTarget(root, parseUiConfig({ static: 'dist' }))).dir, join(root, 'dist'));
  assert.match((await discoverUiTarget(root, parseUiConfig({ static: 'missing' }))).reason, /no index\.html/);
});

test('the static server serves only plain project files', async t => {
  const outside = await project(t, { 'secret.html': page });
  const root = await project(t, {
    'index.html': page,
    'app.js': '1',
    '.env': 'KEY=1',
    'service-account.json': '{}',
    'notes.txt': 'x',
    'sub/index.html': page,
    'shared.html': page,
  });
  await symlink(outside, join(root, 'linked'), 'junction');
  await link(join(root, 'shared.html'), join(root, 'hard.html'));
  assert.equal((await resolveStaticFile(root, '/app.js')).type, 'text/javascript; charset=utf-8');
  assert.equal((await resolveStaticFile(root, '/')).file, join(root, 'index.html'));
  assert.deepEqual(await resolveStaticFile(root, '/sub'), { redirect: '/sub/' });
  for (const path of [
    '/.env',
    '/service-account.json',
    '/notes.txt',
    '/../x',
    '/%2e%2e/x',
    '/a\\b',
    '/linked/secret.html',
    '/hard.html',
    '/%E0%A4%A',
  ])
    assert.equal(await resolveStaticFile(root, path), null, path);
});

test('the built-in check runs Chalko’s own script and protects the assertion data', async t => {
  const root = await project(t, {
    'index.html': page,
    'data/orders.json': '[{"amount":1}]',
    'chalko.config.json': JSON.stringify({
      ui: {
        assertions: [{ id: 'total', selector: '#t', source: 'data/orders.json', aggregate: 'sum', field: 'amount' }],
      },
    }),
  });
  const manifest = await discover(root);
  const ui = manifest.checks.find(check => check.id === 'chalko:ui');
  assert.deepEqual(ui.command, ['node', UI_CHECK_SCRIPT, '--root', '.']);
  assert.equal(ui.cwd, root);
  assert.deepEqual(ui.protectedInputs, ['data/orders.json']);
  const inventory = await validatorInventory(manifest);
  assert.ok(inventory.paths.includes('data/orders.json'));
  assert.ok(inventory.protectedInputs.has('data/orders.json'));
});

test('the built-in check is left out, replaced or blocked as the config says', async t => {
  const empty = await project(t);
  assert.equal(await builtInUiCheck(await discover(empty), undefined), null);
  const site = await project(t, { 'index.html': page });
  const discovered = await discover(site);
  assert.ok(discovered.checks.some(check => check.id === 'chalko:ui'));
  const manifest = { ...discovered, checks: discovered.checks.filter(check => check.id !== 'chalko:ui') };
  assert.equal(await builtInUiCheck(manifest, false), null);
  assert.equal(
    await builtInUiCheck({ ...manifest, checks: [{ id: 'chalko:ui', command: ['npm', 'run', 'ui'] }] }, undefined),
    null,
  );
  // A ui config asks for the check, so a missing target is Blocked rather than silently skipped.
  assert.match((await builtInUiCheck(await discover(empty), { static: 'web' })).blockedReason, /Nothing to render/);
  // Without config, a UI that is there but cannot render is a coverage gap: never Blocked, never left out.
  for (const files of [
    { 'package.json': JSON.stringify({ devDependencies: { vite: '^6' } }) },
    { 'package.json': JSON.stringify({ dependencies: { next: '^15' } }) },
    { 'index.html': '<script type="module" src="/src/main.tsx"></script>' },
    Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(name => [name + '.html', page])),
  ]) {
    const found = (await discover(await project(t, files))).checks.find(check => check.id === 'chalko:ui');
    assert.match(found?.coverageGap ?? '', /^The rendered UI check did not run: .+"ui": false/, Object.keys(files)[0]);
    assert.equal(found.blockedReason, undefined);
  }
  const backend = await project(t, { 'server.mjs': 'export const port = 3000;\n' });
  assert.deepEqual(
    (await discover(backend)).checks.filter(check => check.id === 'chalko:ui'),
    [],
  );
  const unlisted = { assertions: [{ id: 'x', selector: '#x', source: 'data/none.json', aggregate: 'count' }] };
  assert.match((await builtInUiCheck(manifest, unlisted)).blockedReason, /data\/none\.json is not a project file/);
  const previous = process.env.CHALKO_PLAYWRIGHT_PATH;
  process.env.CHALKO_PLAYWRIGHT_PATH = 'chalko-no-such-playwright';
  t.after(() =>
    previous === undefined
      ? delete process.env.CHALKO_PLAYWRIGHT_PATH
      : (process.env.CHALKO_PLAYWRIGHT_PATH = previous),
  );
  assert.match((await builtInUiCheck(manifest, undefined)).blockedReason, /Playwright is not installed/);
  await assert.rejects(
    discover(await project(t, { 'chalko.config.json': JSON.stringify({ ui: { sections: [] } }) })),
    /unknown key ui\.sections/,
  );
});

test('the UI check exits 2 when it cannot run at all, and 1 when the app fails', async t => {
  const main = UI_CHECK_SCRIPT;
  const status = root => spawnSync(process.execPath, [main, '--root', root], { encoding: 'utf8' });
  const empty = status(await project(t));
  assert.equal(empty.status, 2, empty.stdout);
  assert.match(empty.stdout, /could not run: No UI to render/);
  const site = await project(t, { 'index.html': page });
  const noChrome = await runUiCheck(site, { config: null, launch: async () => Promise.reject(Error('no display')) });
  assert.equal(noChrome.unavailable, true);
  assert.match(noChrome.text, /Chrome could not start: no display/);
  const broken = await project(t, { 'server.mjs': 'process.exit(3)' });
  const config = parseUiConfig({ url: 'http://127.0.0.1:1/', start: ['node', 'server.mjs'], startTimeoutMs: 5000 });
  const failed = await runUiCheck(broken, {
    config,
    launch: async () => assert.fail('no browser before the app is up'),
  });
  assert.equal(failed.passed, false);
  assert.equal(failed.unavailable, undefined, failed.text);
});

test('every route and viewport has its own view id and screenshot, readable and bounded', async () => {
  const { viewId } = await import('../src/checks/ui/view.mjs');
  const routes = [
    '/reports/summary.html',
    '/reports-summary.html',
    '/Reports/summary.html',
    '/reports/summary.html?week=1',
    '/reports/summary.html?week=2',
    '/',
    '/' + 'a'.repeat(400),
    '/' + 'a'.repeat(400) + 'b',
  ];
  const ids = routes.flatMap(route => [viewId(route, [1280, 800]), viewId(route, [390, 800])]);
  assert.equal(new Set(ids).size, ids.length, ids.join('\n'));
  for (const id of ids) {
    assert.match(id, /^[a-z0-9-]+-\d+x\d+-[0-9a-f]{8}$/i, id);
    assert.ok(id.length <= 90, id);
  }
  assert.match(viewId('/reports/summary.html', [1280, 800]), /^reports-summary-html-1280x800-/);
  assert.equal(viewId('/', [390, 800]), viewId('/', [390, 800]), 'the same view keeps its id across runs');
});
