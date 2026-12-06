import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectFramework,
  discoverUiTarget,
  runUiCheck,
  builtInUiCheck,
  browserUnavailable,
  UI_CHECK_ID,
} from '../../scripts/chalko/ui-check.mjs';
// Synthetic fixtures only: a stand-in for the project's installed Vite binary, never a real framework install.
const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-fw-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return root;
};
const put = async (root, files) => {
  for (const [n, c] of Object.entries(files)) {
    await mkdir(join(root, n, '..'), { recursive: true });
    await writeFile(join(root, n), c);
  }
};
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const gone = async pid => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
  return !alive(pid);
};
const page = shift =>
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fw</title><style>body{margin:0;padding:16px;font:16px/1.5 system-ui;color:#111;background:#fff}button{font:inherit;padding:12px 20px;border:1px solid #111;background:#eee;color:#111}.row button+button{margin-left:' +
  shift +
  '}</style><main><h1>Orders</h1><div class="row"><button>Add</button><button>Clear</button></div></main>';
// Serves the page on --port like the Vite CLI and records its pid; index.html itself references a build-time entry.
const fakeVite = `import http from 'node:http';import {writeFileSync,readFileSync} from 'node:fs';
const a=process.argv,port=+a[a.indexOf('--port')+1];if(!a.includes('--strictPort')||a[a.indexOf('--host')+1]!=='127.0.0.1')process.exit(9);
writeFileSync('vite-pid.txt',String(process.pid));
http.createServer((q,s)=>{s.writeHead(200,{'content-type':'text/html'});s.end(readFileSync('served.html','utf8'));}).listen(port,'127.0.0.1');`;

test('framework detection uses the project-installed Vite or Next binary and explains a missing install', async t => {
  const root = await dir(t);
  assert.equal(await detectFramework(root), null);
  await put(root, {
    'package.json': JSON.stringify({ devDependencies: { vite: '^6.0.0' } }),
    'index.html': '<script type="module" src="/src/main.ts"></script>',
  });
  const missing = await discoverUiTarget(root, undefined);
  assert.equal(missing.kind, 'none');
  assert.match(missing.reason, /lists vite but node_modules\/vite\/bin\/vite\.js is not installed/);
  await put(root, { 'node_modules/vite/bin/vite.js': fakeVite });
  const t1 = await discoverUiTarget(root, undefined);
  assert.equal(t1.kind, 'server');
  assert.equal(t1.framework, 'vite');
  assert.equal(t1.autoPort, true);
  assert.deepEqual(t1.start.slice(2), ['--port', '{port}', '--strictPort', '--host', '127.0.0.1']);
  assert.equal(t1.start[0], 'node');
  assert.equal(
    (await discoverUiTarget(root, { static: '.' })).kind,
    'none',
    'an explicit ui.static is respected over detection',
  );
  assert.equal((await discoverUiTarget(root, false)).kind, 'none');
  const next = await dir(t);
  await put(next, {
    'package.json': JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }),
    'node_modules/next/dist/bin/next': '//',
  });
  const t2 = await discoverUiTarget(next, undefined);
  assert.equal(t2.framework, 'next');
  assert.deepEqual(t2.start.slice(2), ['dev', '-p', '{port}', '-H', '127.0.0.1']);
  const check = await builtInUiCheck({ root, checks: [] }, {});
  assert.equal(check?.id, UI_CHECK_ID);
});

test(
  'real Chrome: a Vite-style project is checked with zero config on a free port and its dev server is stopped',
  { skip: browserUnavailable() ?? false, timeout: 120000 },
  async t => {
    const root = await dir(t);
    await put(root, {
      'package.json': JSON.stringify({ devDependencies: { vite: '^6.0.0' } }),
      'index.html': '<script type="module" src="/src/main.ts"></script>',
      'node_modules/vite/bin/vite.js': fakeVite,
      'served.html': page('-40px'),
    });
    const seeded = await runUiCheck(root);
    assert.equal(seeded.error, null, seeded.error);
    assert.match(seeded.target, /^server http:\/\/127\.0\.0\.1:\d+ \(vite dev server, zero-config\)$/);
    assert.equal(seeded.passed, false);
    assert.ok(
      seeded.views.some(v => v.problems.some(p => /overlap/.test(p.metric ?? p.id ?? JSON.stringify(p)))),
      JSON.stringify(seeded.views.map(v => v.problems)),
    );
    const pid = +(await readFile(join(root, 'vite-pid.txt'), 'utf8'));
    assert.equal(await gone(pid), true, 'dev server still running after the check');
    await put(root, { 'served.html': page('8px') });
    const fixed = await runUiCheck(root);
    assert.equal(fixed.passed, true, fixed.text);
    assert.equal(
      await gone(+(await readFile(join(root, 'vite-pid.txt'), 'utf8'))),
      true,
      'second dev server still running',
    );
  },
);
