import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, sep } from 'node:path';
import http from 'node:http';
import { startServer } from '../scripts/serve.mjs';
async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-local-api-'));
  let app;
  try {
    const config = {
      mode: 'adapter',
      project: { root: dir.replaceAll('\\', '/'), baseUrl: 'http://127.0.0.1/' },
      goal: 'Controlled browser checks',
      areas: [{ id: 'home', label: 'Home', path: '/#overview' }],
      policy: { cleanPasses: 2, maxCalls: 20, autoRepair: false },
    };
    app = await startServer({
      projectRoot: dir,
      staticRoot: resolve('web'),
      port: 0,
      local: true,
      config,
      inspector: { inspect: async () => ({ findings: [] }), close: async () => {} },
    });
    await fn({ app, dir });
  } finally {
    if (app) await app.close();
    const p = resolve(dir);
    if (!p.startsWith(resolve(tmpdir()) + sep) || !p.split(sep).at(-1).startsWith('chalko-local-api-'))
      throw Error('Unsafe cleanup');
    await rm(p, { recursive: true, force: true });
  }
}
test('local state requires the session token and refuses foreign origins and hosts', () =>
  fixture(async ({ app }) => {
    assert.equal((await fetch(app.url + 'api/local/state')).status, 401);
    const { token } = await (await fetch(app.url + 'api/local/session')).json();
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await fetch(app.url + 'api/local/state', { headers })).status, 200);
    assert.equal(
      (await fetch(app.url + 'api/local/session', { headers: { Origin: 'https://outside.example' } })).status,
      403,
    );
    assert.equal(
      (await fetch(app.url + 'api/local/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status,
      403,
    );
    const hostile = await new Promise((done, reject) => {
      const r = http.get(app.url + 'api/local/session', { headers: { Host: 'outside.example' } }, response => {
        response.resume();
        response.on('end', () => done(response.statusCode));
      });
      r.on('error', reject);
    });
    assert.equal(hostile, 403);
  }));
test('local controls only accept JSON commands and never accept arbitrary project paths', () =>
  fixture(async ({ app, dir }) => {
    const { token } = await (await fetch(app.url + 'api/local/session')).json();
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    assert.equal(
      (
        await fetch(app.url + 'api/local/actions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'text/plain' },
          body: '{"command":"start"}',
        })
      ).status,
      415,
    );
    assert.equal(
      (
        await fetch(app.url + 'api/local/actions', {
          method: 'POST',
          headers,
          body: JSON.stringify({ command: 'start', projectRoot: 'C:/Other' }),
        })
      ).status,
      400,
    );
    const response = await fetch(app.url + 'api/local/actions', {
      method: 'POST',
      headers,
      body: '{"command":"start"}',
    });
    assert.equal(response.status, 200);
    await app.controller.settled();
    assert.equal(app.controller.snapshot().state.status, 'complete');
    const original = JSON.parse(await readFile(join(dir, '.chalko/live/review.state.json'), 'utf8'));
    assert.equal(original.project.root, dir.replaceAll('\\', '/'));
    assert.equal((await fetch(app.url + '.chalko/live/controller.json')).status, 404);
  }));
test('MCP and the panel share the exact same controller ledger', () =>
  fixture(async ({ app }) => {
    const { token } = await (await fetch(app.url + 'api/local/session')).json();
    const headers = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-CHALKO-Client': 'native-test',
    };
    const tool = async (name, args = {}) => {
      const r = await (
        await fetch(app.url + 'api/local/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
      ).json();
      assert.ok(!r.result.isError);
      return JSON.parse(r.result.content[0].text);
    };
    const claimed = await tool('claim_review_job');
    assert.equal(claimed.job.kind, 'scan');
    const panel = await (await fetch(app.url + 'api/local/state', { headers })).json();
    assert.equal(panel.state.jobs[0].id, claimed.job.id);
    assert.equal(panel.state.calls, 1);
    await tool('report_review_result', { jobId: claimed.job.id, result: { findings: [] } });
    assert.equal(app.controller.snapshot().state.jobs[0].status, 'done');
  }));

// Keep a malformed-request crash isolated from the test runner itself.
import { spawn } from 'node:child_process';
test('malformed HTTP targets return 400 and leave the server available', async () => {
  const source = String.raw`
  import {startServer} from './scripts/serve.mjs';
  import net from 'node:net';
  const app=await startServer({staticRoot:'web',port:0,local:false});
  let response='';
  await new Promise((done,reject)=>{
   const socket=net.createConnection({host:'127.0.0.1',port:app.server.address().port},()=>socket.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:'+app.server.address().port+'\r\nConnection: close\r\n\r\n'));
   socket.setTimeout(2000,()=>socket.destroy(Error('Request timed out')));
   socket.on('data',chunk=>response+=chunk.toString());socket.on('end',done);socket.on('error',reject);
  });
  const healthy=await fetch(app.url);
  await healthy.arrayBuffer();
  console.log(JSON.stringify({badStatus:Number(response.match(/^HTTP\/1\.1 (\d+)/)?.[1]),healthyStatus:healthy.status}));
  await app.close();
 `;
  const result = await new Promise((done, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      cwd: resolve('.'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '',
      err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(Error('Isolated HTTP regression timed out'));
    }, 5000);
    child.stdout.on('data', chunk => (out += chunk.toString()));
    child.stderr.on('data', chunk => (err += chunk.toString()));
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      done({ code, out, err });
    });
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), { badStatus: 400, healthyStatus: 200 });
});

test('repository verification endpoint is authenticated, same-origin and never creates an audit', () =>
  fixture(async ({ app, dir }) => {
    assert.equal((await fetch(app.url + 'api/local/verification')).status, 401);
    const { token } = await (await fetch(app.url + 'api/local/session')).json(),
      headers = { Authorization: 'Bearer ' + token };
    assert.equal(
      (await fetch(app.url + 'api/local/verification', { headers: { ...headers, Origin: 'https://outside.example' } }))
        .status,
      403,
    );
    const r = await (await fetch(app.url + 'api/local/verification?projectRoot=C:/Other', { headers })).json();
    assert.equal(r.available, false);
    assert.equal(r.reason, 'no_task');
    await assert.rejects(
      () => readFile(join(dir, '.chalko/task.json')),
      e => e.code === 'ENOENT',
    );
  }));
test('repository verification reads current local CLI evidence without exposing execution payloads', () =>
  fixture(async ({ app, dir }) => {
    const { writeFile } = await import('node:fs/promises'),
      { createTask, runTask } = await import('../scripts/chalko/harness.mjs');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    await writeFile(join(dir, 'app.js'), 'export const value=1;');
    const s = await createTask(dir, 'audit', { adapter: 'codex', checksOnly: true, trustChecks: true });
    await runTask(s);
    const before = await readFile(join(dir, '.chalko/task.json'), 'utf8');
    const { token } = await (await fetch(app.url + 'api/local/session')).json();
    const r = await (
      await fetch(app.url + 'api/local/verification', { headers: { Authorization: 'Bearer ' + token } })
    ).json();
    assert.equal(r.available, true);
    assert.equal(r.gate.status, 'Needs review');
    assert.equal(r.agentCalls, 0);
    assert.equal(r.checks[0].current, true);
    assert.equal(r.checks[0].exitCode, 0);
    assert.ok(!JSON.stringify(r).includes('process.exit'));
    assert.equal(await readFile(join(dir, '.chalko/task.json'), 'utf8'), before);
  }));
