import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReviewPrompt, BACKEND_REVIEW_CHECKLIST } from '../scripts/chalko/prompts.mjs';
import { buildReviewPrompt as baseline } from '../qa/fixtures/v02-review-prompt.mjs';
const instructions = await readFile(new URL('../skills/harness-review/SKILL.md', import.meta.url), 'utf8');
const state = {
  root: 'C:/test',
  manifest: {
    root: 'C:/test',
    stack: ['Node.js'],
    areas: [{ id: 'src', files: 3 }],
    checks: [{ id: 'test' }],
    files: Array.from({ length: 100 }, (_, i) => 'docs/decision-' + i + '.md'),
    digest: 'Repository details\n' + Array.from({ length: 100 }, (_, i) => 'docs/decision-' + i + '.md').join('\n'),
  },
};
const job = { id: 'source-0', kind: 'source', files: ['src/app.mjs', 'src/auth.mjs'] };
test('source worker keeps the full skill and assigned coverage with less repeated global context', () => {
  const text = buildReviewPrompt(state, job, instructions);
  assert.ok(text.startsWith(instructions));
  assert.deepEqual(JSON.parse(text.split('Assigned paths: ')[1].split('\n')[0]), job.files);
  assert.ok(!text.includes('docs/decision-99.md'));
  assert.ok(Buffer.byteLength(text) < Buffer.byteLength(baseline(state, job, instructions)));
});
test('architecture worker retains the repository map for cross-module assessment', () => {
  const text = buildReviewPrompt(state, { ...job, kind: 'architecture' }, instructions);
  assert.ok(text.includes('docs/decision-99.md'));
  assert.match(text, /architecture|cross-module/i);
});

// Backend/HTTP defect recall: a review of a small Node HTTP service must not stop at an IPv6 origin bug; it also covers a `null` Origin
// 500, a global rate-limit map lockout, an uncaught EADDRINUSE, a logged port differing from the real one and mixed error shapes.
const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-prompts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const put = async (root, files) => {
  for (const [n, c] of Object.entries(files)) {
    await mkdir(join(root, n, '..'), { recursive: true });
    await writeFile(join(root, n), c);
  }
};
const at = (root, files, stack = ['JavaScript', 'Node.js']) => ({
  root,
  manifest: { root, stack, checks: [{ id: 'test' }], files, digest: 'Repository details\n' + files.join('\n') },
});
const service =
  "import http from 'node:http';\nconst limits=new Map();\nhttp.createServer((req,res)=>{res.end('ok');}).listen(PORT);\n";
const frontend = {
  'src/App.tsx':
    "import {useState} from 'react';\nexport function App(){const [v,setV]=useState('');window.addEventListener('resize',()=>setV('x'));fetch('/api/accounts');return v;}\n",
  'src/main.tsx': "import {App} from './App';\nexport default App;\n",
  'src/styles.css': 'body{margin:0}\n',
  'index.html': '<!doctype html><div id="root"></div>\n',
};
const has = text => text.includes(BACKEND_REVIEW_CHECKLIST);

test('the backend checklist names the missed defect classes generically and stays small', () => {
  for (const part of [
    '`null` headers',
    'Origin/Host/CORS',
    'IPv6',
    'controlled status',
    'consistent error schema',
    'unhandled 500',
    'unbounded in-memory maps',
    'rate-limit',
    'request bodies',
    'global limit',
    'EADDRINUSE',
    'EACCES',
    'shutdown',
    'port/host consistency across config, code, logs',
    'timeouts and retries',
    'secrets or tokens in logs',
  ])
    assert.ok(BACKEND_REVIEW_CHECKLIST.includes(part), part);
  assert.ok(
    Buffer.byteLength(BACKEND_REVIEW_CHECKLIST) <= 700,
    'checklist bytes: ' + Buffer.byteLength(BACKEND_REVIEW_CHECKLIST),
  );
  assert.ok(!/accounts?|\[::1\]/i.test(BACKEND_REVIEW_CHECKLIST), 'no project-specific names');
});
test('a source job over server code gets the backend checklist; detection uses its content or its path', async t => {
  const root = await dir(t);
  await put(root, { 'index.mjs': service, 'lib/util.mjs': 'export const x=1;\n', ...frontend });
  const s = at(root, ['index.mjs', 'lib/util.mjs', ...Object.keys(frontend)]);
  const backend = buildReviewPrompt(
      s,
      { id: 'source-0', kind: 'source', files: ['index.mjs', 'lib/util.mjs'] },
      instructions,
    ),
    plain = buildReviewPrompt(s, { id: 'source-1', kind: 'source', files: ['lib/util.mjs'] }, instructions);
  assert.ok(has(backend), 'node:http createServer().listen() in an assigned file');
  assert.ok(!has(plain), 'a plain utility module');
  assert.equal(
    Buffer.byteLength(backend) - Buffer.byteLength(plain),
    Buffer.byteLength(BACKEND_REVIEW_CHECKLIST) + Buffer.byteLength(',"index.mjs"'),
    'only the checklist and the extra path are added',
  );
  const unreadable = at(join(root, 'missing'), []);
  for (const path of ['server/accounts.ts', 'src/routes/hooks.server.ts', 'src/routes/+server.js', 'backend/main.go'])
    assert.ok(has(buildReviewPrompt(unreadable, { kind: 'source', files: [path] }, '')), path);
  for (const path of ['src/api/users.py', 'app/api/login/route.ts', 'src/controllers/a.js', 'test/server.test.mjs'])
    assert.ok(
      !has(buildReviewPrompt(unreadable, { kind: 'source', files: [path] }, '')),
      path + ': ambiguous or test path without content',
    );
  for (const [file, code] of [
    ['app.js', "const express=require('express');\n"],
    ['main.py', 'from fastapi import FastAPI\napp=FastAPI()\n'],
    ['main.go', 'http.ListenAndServe(":8080", nil)\n'],
    ['srv.mjs', 'server.listen({ port: 0 });\n'],
    ['app/api/login/route.ts', 'export async function POST(request){return Response.json({ok:true});}\n'],
    ['src/controllers/user.js', 'export const show=(req,res)=>res.status(404).json({error:"missing"});\n'],
  ]) {
    await put(root, { [file]: code });
    assert.ok(has(buildReviewPrompt(s, { kind: 'source', files: [file] }, '')), file);
  }
});
test('runtime and framework servers beyond Node http are detected by content, stack or package dependencies', async t => {
  const root = await dir(t),
    s = at(root, []);
  for (const [file, code] of [
    ['main.ts', 'Deno.serve({port:8000},()=>new Response("ok"));\n'],
    ['index.ts', 'Bun.serve({fetch(){return new Response("ok");}});\n'],
    ['run.py', 'import uvicorn\nuvicorn.run("app:app")\n'],
    ['serve.py', 'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n'],
    ['legacy.py', 'httpd=HTTPServer(("",8000),Handler)\n'],
  ]) {
    await put(root, { [file]: code });
    assert.ok(has(buildReviewPrompt(s, { kind: 'source', files: [file] }, '')), file);
  }
  await put(root, frontend);
  const files = Object.keys(frontend);
  for (const stack of [['Koa'], ['Hono'], ['NestJS'], ['Hapi']])
    assert.ok(
      has(buildReviewPrompt(at(root, files, ['Node.js', ...stack]), { kind: 'architecture', files }, '')),
      stack[0],
    );
  const digest = deps => ({
    ...at(root, files),
    manifest: {
      ...at(root, files).manifest,
      digest: 'Repository details\npackage.json; dependencies: ' + deps + '; scripts: start',
    },
  });
  assert.ok(
    has(buildReviewPrompt(digest('koa, koa-router'), { kind: 'architecture', files }, '')),
    'koa package dependency',
  );
  assert.ok(
    !has(buildReviewPrompt(digest('react, vite'), { kind: 'architecture', files }, '')),
    'frontend dependencies',
  );
  assert.ok(
    !has(buildReviewPrompt(digest('koa'), { kind: 'source', files }, '')),
    'a source job keeps job-local signals',
  );
});
test('a pure frontend source job does not get the backend checklist', async t => {
  const root = await dir(t);
  await put(root, frontend);
  const s = at(root, Object.keys(frontend), ['JavaScript', 'React', 'TypeScript', 'Web frontend']);
  assert.ok(!has(buildReviewPrompt(s, { id: 'source-0', kind: 'source', files: Object.keys(frontend) }, instructions)));
  assert.ok(
    !has(buildReviewPrompt(s, { kind: 'architecture', files: Object.keys(frontend) }, instructions)),
    'a frontend-only repository architecture pass',
  );
  assert.ok(
    !has(
      buildReviewPrompt(
        { ...s, manifest: { ...s.manifest, stack: ['Express', 'Node.js'] } },
        { kind: 'source', files: Object.keys(frontend) },
        '',
      ),
    ),
    'a framework elsewhere in the repository does not reach a frontend source job',
  );
});
test('architecture and combined jobs get the checklist when the repository has server code', async t => {
  const root = await dir(t);
  await put(root, { 'index.mjs': service, ...frontend });
  const files = ['index.mjs', ...Object.keys(frontend)],
    s = at(root, files);
  assert.ok(
    has(buildReviewPrompt(s, { id: 'source-architecture', kind: 'comprehensive', files }, instructions)),
    'combined job reading index.mjs',
  );
  assert.ok(
    has(buildReviewPrompt(s, { kind: 'architecture', files: ['index.mjs', 'src/App.tsx'] }, instructions)),
    'architecture pass with the server entry',
  );
  assert.ok(
    has(
      buildReviewPrompt(
        at(root, [...files, 'server/routes.mjs']),
        { kind: 'architecture', files: ['src/App.tsx'] },
        '',
      ),
    ),
    'a server path elsewhere in the repository',
  );
  assert.ok(
    has(
      buildReviewPrompt(at(root, files, ['Express', 'Node.js']), { kind: 'architecture', files: ['src/App.tsx'] }, ''),
    ),
    'a server framework in the stack',
  );
  const combined = buildReviewPrompt(s, { id: 'source-architecture', kind: 'comprehensive', files }, instructions);
  assert.ok(
    combined.indexOf(BACKEND_REVIEW_CHECKLIST) < combined.indexOf('Harness check registration'),
    'the checklist sits with the review objectives',
  );
});
test('a frontend-only repository with an api/ fetch client and a Vite dev server gets no checklist', async t => {
  const root = await dir(t),
    extra = {
      'src/api/client.ts': "export const getUser=id=>fetch('/api/users/'+id).then(r=>r.json());\n",
      'vite.config.ts': "import {defineConfig} from 'vite';\nexport default defineConfig({server:{port:5173}});\n",
      'scripts/dev.mjs':
        "import {createServer} from 'vite';\nconst server=await createServer({server:{port:5173}});\nawait server.listen(5173);\n",
      'test/helpers.mjs': "import http from 'node:http';\nexport const serve=()=>http.createServer().listen(0);\n",
    };
  await put(root, { ...frontend, ...extra });
  const files = [...Object.keys(frontend), ...Object.keys(extra)],
    s = at(root, files, ['JavaScript', 'React', 'TypeScript', 'Web frontend']);
  assert.ok(
    !has(
      buildReviewPrompt(
        s,
        { kind: 'architecture', files: ['src/App.tsx', 'src/api/client.ts', 'vite.config.ts', 'scripts/dev.mjs'] },
        instructions,
      ),
    ),
    'architecture job',
  );
  assert.ok(
    !has(buildReviewPrompt(s, { id: 'source-architecture', kind: 'comprehensive', files }, instructions)),
    'combined job',
  );
  await put(root, {
    'src/api/server-routes.mjs': "import express from 'express';\nexport const router=express.Router();\n",
  });
  assert.ok(
    has(
      buildReviewPrompt(
        at(root, [...files, 'src/api/server-routes.mjs']),
        { kind: 'architecture', files: ['src/App.tsx'] },
        '',
      ),
    ),
    'an api/ file confirmed by content elsewhere in the repository',
  );
});
test('the content scan does not follow a symlinked or junction directory out of the root', async t => {
  const root = await dir(t),
    inner = join(root, 'repo');
  await put(root, { 'outside/index.mjs': service, 'repo/local/index.mjs': service });
  try {
    await symlink(join(root, 'outside'), join(inner, 'linked'), 'junction');
  } catch (error) {
    t.skip('cannot create a directory link: ' + error.code);
    return;
  }
  assert.equal(await readFile(join(inner, 'linked/index.mjs'), 'utf8'), service, 'the link resolves outside the root');
  const s = at(inner, ['linked/index.mjs', 'local/index.mjs']);
  assert.ok(!has(buildReviewPrompt(s, { kind: 'source', files: ['linked/index.mjs'] }, '')), 'outside the real root');
  assert.ok(has(buildReviewPrompt(s, { kind: 'source', files: ['local/index.mjs'] }, '')), 'inside the real root');
});
test('the content scan reads only assigned code files inside the root', async t => {
  const root = await dir(t),
    inner = join(root, 'repo');
  await put(root, {
    'outside.mjs': service,
    'repo/notes.md': service,
    'repo/big.mjs': '//' + 'x'.repeat(70000) + '\n' + service,
  });
  const s = at(inner, ['notes.md', 'big.mjs']);
  for (const path of ['../outside.mjs', join(root, 'outside.mjs'), 'notes.md', 'big.mjs', 'absent.mjs'])
    assert.ok(!has(buildReviewPrompt(s, { kind: 'source', files: [path] }, '')), path);
});

// Limiters that count an attempt only after the body is parsed and validated let malformed, oversized or wrong-type requests bypass
// the shared budget.
test('the backend checklist asks for rate limits that count attempts before body parsing', () => {
  assert.match(BACKEND_REVIEW_CHECKLIST, /rate limits count each attempt before body parsing\/validation/);
});
