import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { routeFromFile, detectRouter, affectedRoutes, uiPlan } from '../../scripts/chalko/ui-routes.mjs';
import { inspectRepository } from '../../scripts/chalko/repository.mjs';
import { sessionHead } from '../../scripts/chalko/gate.mjs';
import { uiViewId } from '../../scripts/chalko/ui-check.mjs';

test('router files map to routes; layouts, special files, API routes and dynamic segments do not', () => {
  const expo = { kind: 'expo-router', dir: 'src/app' };
  for (const [file, route] of [
    ['src/app/(tabs)/index.tsx', '/'],
    ['src/app/(tabs)/compare.tsx', '/compare'],
    ['src/app/account.tsx', '/account'],
    ['src/app/(tabs)/_layout.web.tsx', null],
    ['src/app/+not-found.tsx', null],
    ['src/app/product/[code].tsx', null],
    ['src/app/settings/index.web.tsx', '/settings'],
    ['src/app/notes.md', null],
  ])
    assert.equal(routeFromFile(file, expo), route, file);
  const app = { kind: 'next-app', dir: 'app' };
  for (const [file, route] of [
    ['app/page.tsx', '/'],
    ['app/(shop)/cart/page.tsx', '/cart'],
    ['app/cart/layout.tsx', null],
    ['app/blog/[slug]/page.tsx', null],
    ['app/@modal/page.tsx', null],
  ])
    assert.equal(routeFromFile(file, app), route, file);
  const pages = { kind: 'next-pages', dir: 'pages' };
  for (const [file, route] of [
    ['pages/index.tsx', '/'],
    ['pages/about.jsx', '/about'],
    ['pages/_app.tsx', null],
    ['pages/api/hello.ts', null],
  ])
    assert.equal(routeFromFile(file, pages), route, file);
});
test('affected routes are those whose page or an import within three hops changed, nearest first', () => {
  const router = { kind: 'expo-router', dir: 'src/app' },
    files = [
      'src/app/(tabs)/index.tsx',
      'src/app/(tabs)/compare.tsx',
      'src/app/account.tsx',
      'src/app/privacy.tsx',
      'src/screens/compare.tsx',
      'src/components/table.tsx',
      'src/theme.ts',
    ];
  const imports = {
    'src/app/(tabs)/compare.tsx': ['src/screens/compare.tsx'],
    'src/screens/compare.tsx': ['src/components/table.tsx'],
    'src/components/table.tsx': ['src/theme.ts'],
    'src/app/(tabs)/index.tsx': ['src/theme.ts'],
  };
  assert.deepEqual(affectedRoutes(files, imports, new Set(['src/screens/compare.tsx']), router), ['/compare']);
  assert.deepEqual(
    affectedRoutes(files, imports, new Set(['src/app/account.tsx', 'src/components/table.tsx']), router),
    ['/account', '/compare'],
  );
  assert.deepEqual(
    affectedRoutes(files, imports, new Set(['src/theme.ts']), router),
    ['/', '/compare'],
    'index reaches theme in one hop, compare in three',
  );
  assert.deepEqual(affectedRoutes(files, imports, new Set(['src/server.ts']), router), []);
});
test("the UI plan renders the session's affected screens and puts them first in the visual review", async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
    );
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'expo-router': '1.0.0' } }));
  await mkdir(join(root, 'src/app/(tabs)'), { recursive: true });
  await mkdir(join(root, 'src/screens'), { recursive: true });
  await writeFile(join(root, 'src/app/(tabs)/index.tsx'), 'export default function Home(){return null}\n');
  await writeFile(
    join(root, 'src/app/(tabs)/compare.tsx'),
    "import Compare from '@/screens/compare';\nexport default Compare;\n",
  );
  await writeFile(join(root, 'src/screens/compare.tsx'), 'export default function Compare(){return null}\n');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const plan = async () =>
    uiPlan(root, {
      routes: ['/'],
      viewports: [
        [390, 844],
        [1280, 800],
      ],
      manifest: await inspectRepository(root),
      maxViews: 4,
      viewId: uiViewId,
    });
  assert.deepEqual(
    await plan(),
    { routes: ['/'], affected: [], visualViews: ['root-390x844', 'root-1280x800'] },
    'no session baseline: the configured routes only',
  );
  assert.equal((await detectRouter(root, (await inspectRepository(root)).files)).kind, 'expo-router');
  await mkdir(join(root, '.chalko'));
  await writeFile(
    join(root, '.chalko/session.json'),
    JSON.stringify({ baseHead: await sessionHead(root), carried: null }),
  );
  assert.deepEqual((await plan()).affected, [], 'nothing changed yet');
  await writeFile(join(root, 'src/screens/compare.tsx'), 'export default function Compare(){return "new"}\n');
  assert.deepEqual(await plan(), {
    routes: ['/', '/compare'],
    affected: ['/compare'],
    visualViews: ['compare-390x844', 'compare-1280x800', 'root-390x844', 'root-1280x800'],
  });
});
test('an affected configured route keeps its place in the visual review by closeness to the change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-routes-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
    );
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'expo-router': '1.0.0' } }));
  await mkdir(join(root, 'src/app'), { recursive: true });
  await writeFile(join(root, 'src/app/index.tsx'), 'export default function Home(){return null}\n');
  await writeFile(join(root, 'src/app/about.tsx'), 'export default function About(){return null}\n');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  await mkdir(join(root, '.chalko'));
  await writeFile(
    join(root, '.chalko/session.json'),
    JSON.stringify({ baseHead: await sessionHead(root), carried: null }),
  );
  await writeFile(join(root, 'src/app/index.tsx'), 'export default function Home(){return "changed"}\n');
  const plan = await uiPlan(root, {
    routes: ['/', '/about'],
    viewports: [[390, 844]],
    manifest: await inspectRepository(root),
    maxViews: 4,
    viewId: uiViewId,
  });
  assert.deepEqual(plan, { routes: ['/', '/about'], affected: [], visualViews: ['root-390x844', 'about-390x844'] });
});
test('the UI check runs as a program through the route plan and renders the changed screen', async t => {
  const { browserUnavailable } = await import('../../scripts/chalko/ui-check.mjs');
  if (browserUnavailable()) {
    t.skip('no browser');
    return;
  }
  const net = await import('node:net'),
    port = await new Promise(ok => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => ok(p));
      });
    });
  const root = await mkdtemp(join(tmpdir(), 'chalko-routes-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
    );
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'expo-router': '1.0.0' } }));
  await mkdir(join(root, 'src/app'), { recursive: true });
  await writeFile(join(root, 'src/app/index.tsx'), 'export default function Home(){return null}\n');
  await writeFile(join(root, 'src/app/about.tsx'), 'export default function About(){return null}\n');
  await writeFile(
    join(root, 'server.mjs'),
    "import http from 'node:http';http.createServer((q,r)=>{r.writeHead(200,{'content-type':'text/html'});r.end('<!doctype html><html lang=\"en\"><title>x</title><main><h1>'+q.url+'</h1></main></html>');}).listen(Number(process.argv[2]),'127.0.0.1');\n",
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      ui: {
        url: 'http://127.0.0.1:' + port + '/',
        start: ['node', 'server.mjs', String(port)],
        viewports: [[390, 844]],
      },
    }),
  );
  await writeFile(join(root, '.gitignore'), '.chalko/\n');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  await mkdir(join(root, '.chalko'), { recursive: true });
  await writeFile(
    join(root, '.chalko/session.json'),
    JSON.stringify({ baseHead: await sessionHead(root), carried: null }),
  );
  await writeFile(join(root, 'src/app/about.tsx'), 'export default function About(){return "changed"}\n');
  const script = new URL('../../scripts/chalko/ui-check.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const out = await new Promise((ok, no) =>
    execFile(process.execPath, [script, '--root', '.'], { cwd: root, timeout: 120000 }, (e, stdout, stderr) =>
      e && !stdout ? no(new Error(stderr || e.message)) : ok(stdout),
    ),
  );
  assert.match(out, /CHALKO UI check passed .*2 view\(s\) = 2 route\(s\)/, out);
  const evidence = JSON.parse(
    await (await import('node:fs/promises')).readFile(join(root, '.chalko/ui/ui-check.json'), 'utf8'),
  );
  assert.deepEqual(evidence.affectedRoutes, ['/about']);
});
