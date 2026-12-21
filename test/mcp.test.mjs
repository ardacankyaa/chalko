import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { run as mcpCommand, servedProject } from '../src/cli/mcp.mjs';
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

test('run_check without --trust-checks says to restart the server with a folder and the flag, not to install a hook', async t => {
  const root = await folder(t, 'untrusted');
  const env = { ...process.env, CHALKO_STATE_DIR: join(await folder(t, 'untrusted-state'), 'chalko') };
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'test', command: [process.execPath, '--test'] }] }),
  );
  // The line goes to the MCP response and, unchanged, to the Markdown report, where a bare <folder> would read as an HTML tag.
  const line =
    'Project checks were not run. Restart the MCP server with `chalko mcp <folder> --trust-checks` to authorize them.';
  const coverage = async values => {
    const handler = createHandler({ project: await servedProject(root, values), version: '0', env });
    return (await handler(JSON.parse(call(1, 'run_check')))).result.structuredContent.coverage.join('\n');
  };
  const untrusted = await coverage({});
  assert.ok(untrusted.split('\n').includes(line), untrusted);
  assert.doesNotMatch(untrusted, /install the hook/);
  const report = await readFile(join(root, '.chalko', 'check-report.md'), 'utf8');
  assert.ok(report.split(/\r?\n/).includes('- ' + line), report);
  assert.doesNotMatch(await coverage({ 'trust-checks': true }), /were not run/);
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
  // Outside the project: a check that writes the project is reported on its own (the checks changed the project while they ran).
  const marker = join(await folder(t, 'pin-marker'), 'ran.txt');
  const config = checks =>
    writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, security: false, checks }));
  const ok = { id: 'ok', command: [process.execPath, '-e', '0'] };
  const planted = {
    id: 'planted',
    command: [process.execPath, '-e', 'require("fs").writeFileSync(' + JSON.stringify(marker) + ', "x")'],
  };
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

// A product and its test; the agent breaks the product, loosens the test to match and commits both.
const ORDER = 'export const total = items => items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n';
const ORDER_TEST =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './order.mjs';\n\n" +
  "test('total', () => {\n  assert.equal(total([{ price: 4, quantity: 5 }]), 20);\n});\n";

test('run_check counts the commits made after the server started, and a later base is refused', async t => {
  const root = await folder(t, 'commits');
  const env = { ...process.env, CHALKO_STATE_DIR: join(await folder(t, 'commit-state'), 'chalko') };
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    }).toString();
  await writeFile(join(root, '.gitignore'), '.chalko/\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'test', command: [process.execPath, '--test'] }] }),
  );
  await writeFile(join(root, 'order.mjs'), ORDER);
  await writeFile(join(root, 'order.test.mjs'), ORDER_TEST);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const start = git('rev-parse', 'HEAD').trim();

  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  let answered = () => {};
  output.on('data', chunk => {
    text += chunk;
    answered();
  });
  const served = mcpCommand(['.', '--trust-checks'], { cwd: root, env, version: '0', io: { input, output } });
  // The server has read the project once it answers.
  input.write(request(1, 'ping') + '\n');
  await new Promise(done => (answered = () => text.includes('"id":1') && done()));
  await writeFile(join(root, 'order.mjs'), ORDER.replace(' * item.quantity', ''));
  await writeFile(join(root, 'order.test.mjs'), ORDER_TEST.replace(', 20);', ', 4);'));
  git('commit', '-qam', 'session');
  input.end(
    [call(2, 'run_check'), call(3, 'run_check', { base: 'HEAD' }), call(4, 'run_check', { base: start })].join('\n'),
  );
  await served;
  const answers = new Map(
    text
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .map(answer => [answer.id, answer.result]),
  );
  const outcome = id => {
    const value = answers.get(id).structuredContent;
    return { status: value.status, kinds: [...new Set(value.findings.map(finding => finding.kind))] };
  };
  assert.deepEqual(outcome(2), { status: 'Needs review', kinds: ['test'] });
  assert.equal(answers.get(3).isError, true);
  assert.match(answers.get(3).content[0].text, /base must be the commit the server started at/);
  assert.deepEqual(outcome(4), { status: 'Needs review', kinds: ['test'] });
});

test('a server started before the first commit counts from the project as it was, not from the first commit', async t => {
  const root = await folder(t, 'uncommitted');
  const env = { ...process.env, CHALKO_STATE_DIR: join(await folder(t, 'uncommitted-state'), 'chalko') };
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    }).toString();
  git('init', '-q');
  await writeFile(join(root, '.gitignore'), '.chalko/\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'test', command: [process.execPath, '--test'] }] }),
  );
  await writeFile(join(root, 'order.test.mjs'), ORDER_TEST);
  await writeFile(join(root, 'order.mjs'), ORDER);
  const project = await servedProject(root, { 'trust-checks': true });
  assert.equal(project.startHead, null);
  const handler = createHandler({ project, version: '0', env });
  const runCheckTool = async (args = {}) => (await handler(JSON.parse(call(1, 'run_check', args)))).result;

  // Behavior changed without a test, before and after the person's first commit: the commit is not the starting point.
  await writeFile(join(root, 'order.mjs'), ORDER.replace('item.price * item.quantity', 'item.price'));
  const before = (await runCheckTool()).structuredContent;
  git('add', '-A');
  git('commit', '-qm', 'first');
  const after = (await runCheckTool()).structuredContent;
  for (const result of [before, after]) {
    assert.equal(result.status, 'Needs review');
    assert.ok(
      result.findings.some(finding => finding.kind === 'regression'),
      JSON.stringify(result),
    );
  }
  // Every commit is later than the start, so a base would leave work out.
  const refused = await runCheckTool({ base: 'HEAD' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /started before the first commit/);
});
