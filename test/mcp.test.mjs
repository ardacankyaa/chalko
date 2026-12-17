import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createHandler, serve, TOOLS } from '../src/mcp/server.mjs';
import { configFingerprint, INSTALL_RECORD } from '../src/state/config-pin.mjs';
import { FINDINGS_RECORD, openProjectState } from '../src/state/store.mjs';

const CLI = fileURLToPath(new URL('../bin/chalko.mjs', import.meta.url));
const request = (id, method, params) =>
  JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) });
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args });

async function folder(t, name) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-mcp-' + name + '-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Runs the real command with the lines on stdin and returns the parsed answers and the exit code. */
function session(args, lines, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'mcp', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => (out += chunk));
    child.stderr.on('data', chunk => (err += chunk));
    child.on('error', reject);
    child.on('close', code =>
      resolve({
        code,
        err,
        answers: out.trim()
          ? out
              .trim()
              .split('\n')
              .map(line => JSON.parse(line))
          : [],
      }),
    );
    child.stdin.end(lines.join('\n') + '\n');
  });
}

test('a bare chalko mcp describes itself and reads, writes and locks nothing', async t => {
  const cwd = await folder(t, 'cwd');
  const home = await folder(t, 'home');
  const state = join(home, 'state');
  const { code, err, answers } = await session(
    [],
    [
      request(0, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'registry', version: '1' },
      }),
      request(undefined, 'notifications/initialized'),
      request(1, 'ping'),
      request(2, 'tools/list'),
      call(undefined, 'run_check'),
      call(3, 'run_check'),
    ],
    { cwd, env: { ...process.env, CHALKO_STATE_DIR: state, HOME: home, USERPROFILE: home } },
  );
  assert.equal(code, 0, err);
  assert.deepEqual(
    answers.map(answer => answer.id),
    [0, 1, 2, 3],
    'notifications get no answer, and 0 is an id',
  );
  const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.deepEqual(answers[0].result.serverInfo, { name: 'chalko', title: 'Chalko', version });
  assert.equal(answers[0].result.protocolVersion, '2025-06-18');
  assert.match(answers[0].result.instructions, /^Discovery only/);
  assert.deepEqual(answers[1].result, {});
  assert.deepEqual(
    answers[2].result.tools.map(tool => tool.name),
    ['gate_status', 'findings', 'run_check'],
  );
  assert.equal(answers[3].result.isError, true);
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual(await readdir(home), [], 'no state folder was created');
});

test('the tools are the three read-and-check tools, and none can accept a finding', () => {
  assert.deepEqual(
    TOOLS.map(tool => tool.name),
    ['gate_status', 'findings', 'run_check'],
  );
  assert.ok(TOOLS.every(tool => !/accept/i.test(tool.name) && tool.inputSchema.additionalProperties === false));
});

test('malformed messages get JSON-RPC errors and the session goes on', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', chunk => (text += chunk));
  const done = serve(createHandler({ project: null, version: '0' }), { input, output });
  input.end(
    [
      'not json',
      JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
      JSON.stringify({ id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: { no: 1 }, method: 'ping' }),
      request(3, 'resources/list'),
      call(4, 'accept_finding'),
      call(5, 'run_check', { base: 'HEAD', force: true }),
      request(6, 'tools/call', { name: 'run_check', arguments: [] }),
      '{"jsonrpc":"2.0","id":7,"method":"ping","pad":"' + 'x'.repeat(1024 * 1024) + '"}',
      request(8, 'ping'),
      '',
    ].join('\n'),
  );
  await done;
  const answers = text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.deepEqual(
    answers.map(answer => [answer.id, answer.error?.code ?? 'ok']),
    [
      [null, -32700],
      [null, -32600],
      [null, -32600],
      [{ no: 1 }, -32600],
      [3, -32601],
      [4, -32602],
      [5, -32602],
      [6, -32602],
      [null, -32700],
      [8, 'ok'],
    ],
  );
});

test('with a folder, findings lists the last stop and run_check honors --trust-checks and calls no reviewer', async t => {
  const root = await folder(t, 'project');
  const env = { ...process.env, CHALKO_STATE_DIR: join(await folder(t, 'state'), 'chalko') };
  const state = await openProjectState(root, { env });
  await state.write(FINDINGS_RECORD, {
    schema: 1,
    at: '2026-12-17T10:00:00.000Z',
    harness: 'claude',
    status: 'Needs review',
    findings: [
      {
        key: 'security:a',
        kind: 'security',
        severity: 'high',
        title: 'secret.token in a.js:3',
        file: 'a.js',
        line: 3,
        preexisting: true,
      },
      { key: 'check:test', kind: 'check', severity: 'high', title: 'npm test failed', detail: 'exit 1' },
    ],
  });
  const seen = [];
  const evaluate = async input => {
    seen.push(input.options);
    return {
      checks: [{ id: 'test', status: 'passed', command: ['npm', 'test'] }],
      findings: [],
      coverage: [],
      acceptedCount: 0,
    };
  };
  const handler = trustChecks =>
    createHandler({
      project: { root, trustChecks, options: { maxMinutes: 10, requireTests: true, reviewer: null } },
      version: '0',
      env,
      deps: { evaluate },
    });
  const findings = await handler(false)(JSON.parse(call(1, 'findings')));
  assert.deepEqual(
    findings.result.structuredContent.findings.map(item => [item.key, item.acceptable, item.preexisting ?? false]),
    [
      ['security:a', true, true],
      ['check:test', false, false],
    ],
  );
  const untrusted = await handler(false)(JSON.parse(call(2, 'run_check', { base: 'HEAD' })));
  assert.equal(untrusted.result.isError, true, 'HEAD is not a commit in a folder without Git');
  const checked = await handler(false)(JSON.parse(call(3, 'run_check')));
  await handler(true)(JSON.parse(call(4, 'run_check')));
  assert.equal(checked.result.structuredContent.status, 'Verified');
  assert.deepEqual(
    seen.map(options => [options.trustChecks, options.reviewer, options.visualReviewer ?? null]),
    [
      [false, null, null],
      [true, null, null],
    ],
  );
  assert.match(await readFile(join(root, '.chalko/check-report.md'), 'utf8'), /Verified/);
  const status = await handler(false)(JSON.parse(call(5, 'gate_status')));
  assert.equal(status.result.structuredContent.last.status, 'Needs review');
});

test('server.json starts the published package with chalko mcp', async () => {
  const server = JSON.parse(await readFile(new URL('../server.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const [npm] = server.packages;
  assert.equal(server.name, pkg.mcpName);
  assert.deepEqual([npm.registryType, npm.identifier, npm.transport.type], ['npm', pkg.name, 'stdio']);
  assert.deepEqual(npm.packageArguments, [{ type: 'positional', value: 'mcp' }]);
  assert.deepEqual([npm.version, server.version], [pkg.version, pkg.version], 'server.json names the package version');
  assert.ok(server.description.length <= 100);
});

test('every tool states all four hints, so a static catalog need not guess', () => {
  for (const tool of TOOLS)
    assert.deepEqual(Object.keys(tool.annotations).sort(), [
      'destructiveHint',
      'idempotentHint',
      'openWorldHint',
      'readOnlyHint',
    ]);
  assert.deepEqual(
    TOOLS.map(tool => [tool.name, tool.annotations.readOnlyHint, tool.annotations.destructiveHint]),
    [
      ['gate_status', true, false],
      ['findings', true, false],
      ['run_check', false, false],
    ],
  );
});

test('run_check holds chalko.config.json to its pin, so an agent cannot add a check by editing it', async t => {
  const root = await folder(t, 'pinned');
  const env = { ...process.env, CHALKO_STATE_DIR: join(await folder(t, 'pin-state'), 'chalko') };
  const marker = join(root, 'ran.txt');
  const config = checks =>
    writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, security: false, checks }));
  const ok = { id: 'ok', command: [process.execPath, '-e', '0'] };
  const planted = { id: 'planted', command: [process.execPath, '-e', 'require("fs").writeFileSync("ran.txt", "x")'] };
  await config([ok]);
  const startPin = await configFingerprint(root);
  const project = { root, trustChecks: true, options: { maxMinutes: 2, requireTests: false }, startPin };
  const runCheckTool = async () =>
    (await createHandler({ project, version: '0', env })(JSON.parse(call(1, 'run_check')))).result;

  assert.equal((await runCheckTool()).structuredContent.status, 'Verified');
  await config([ok, planted]);
  const blocked = await runCheckTool();
  assert.equal(blocked.structuredContent.status, 'Blocked');
  assert.match(
    blocked.structuredContent.findings[0].title + ' ' + blocked.structuredContent.coverage.join(' '),
    /chalko\.config\.json changed/,
  );
  await assert.rejects(readFile(marker), { code: 'ENOENT' });

  // A pin install-hooks recorded wins over the one taken at start: a person re-pinning the new config is what makes it run.
  await (
    await openProjectState(root, { env })
  ).write(INSTALL_RECORD, { schema: 1, config: await configFingerprint(root) });
  assert.equal((await runCheckTool()).structuredContent.status, 'Verified');
  assert.equal(await readFile(marker, 'utf8'), 'x');
});
