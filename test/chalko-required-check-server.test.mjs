import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { buildAgentCommand } from '../scripts/chalko/agents.mjs';
import {
  parseCheckList,
  runRequiredChecks,
  serveRequiredChecks,
  REQUIRED_CHECK_TOOL,
  MAX_REQUIRED_CHECK_RUNS,
} from '../scripts/chalko/required-check-server.mjs';
// A native repair can run the project's required checks itself, so it can try a fix against the failing check. Synthetic commands only;
// no provider is called.
const server = fileURLToPath(new URL('../scripts/chalko/required-check-server.mjs', import.meta.url));
test('a Claude native repair gets the argument-free required-check tool, and nothing else does', () => {
  const list = join(tmpdir(), 'repair-checks.json');
  const args = buildAgentCommand({
    adapter: 'claude',
    root: tmpdir(),
    prompt: 'x',
    readOnly: false,
    requiredChecksFile: list,
  });
  const allowed = args[args.indexOf('--allowedTools') + 1],
    config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.match(allowed, /mcp__chalko_required__run_required_checks/);
  assert.equal(args.includes('--disallowedTools'), false);
  assert.deepEqual(config.mcpServers.chalko_required.args, [server, list]);
  assert.equal(args[args.indexOf('--max-turns') + 1], '16', 'an editing session gets room to finish its repair');
  const plain = buildAgentCommand({ adapter: 'claude', root: tmpdir(), prompt: 'x', readOnly: false });
  assert.equal(plain[plain.indexOf('--max-turns') + 1], '16');
  assert.equal(
    buildAgentCommand({ adapter: 'claude', root: tmpdir(), prompt: 'x' }).at(
      buildAgentCommand({ adapter: 'claude', root: tmpdir(), prompt: 'x' }).indexOf('--max-turns') + 1,
    ),
    '8',
    'read-only sessions keep 8 turns',
  );
  // Native A/B 2026-12-05: an 80 KB page that did not fit the prompt ran a tools-mode review out of 8 turns.
  const reading = buildAgentCommand({ adapter: 'claude', root: tmpdir(), prompt: 'x', readFiles: true });
  assert.equal(
    reading[reading.indexOf('--max-turns') + 1],
    '16',
    'a review that must read its files with tools gets 16',
  );
  assert.ok(plain.includes('--disallowedTools'));
  for (const bad of [
    { readOnly: true },
    { purpose: 'edit-proposal' },
    { requiredChecksFile: 'relative.json' },
    { adapter: 'codex' },
  ])
    assert.throws(
      () =>
        buildAgentCommand({
          adapter: 'claude',
          root: tmpdir(),
          prompt: 'x',
          readOnly: false,
          requiredChecksFile: list,
          ...bad,
        }),
      /Required check runs|Unsupported|scoped/,
      JSON.stringify(bad),
    );
});
test('the tool runs every listed check and reports the failing parts; it accepts no arguments and stops after its run limit', async () => {
  const checks = parseCheckList(
    JSON.stringify({
      schema: 1,
      checks: [
        { id: 'test', command: ['node', 't.mjs'], cwd: '/p' },
        { id: 'product', command: ['node', 'p.mjs'], cwd: '/p', timeoutMs: 999999 },
      ],
    }),
  );
  assert.equal(checks[1].timeoutMs, 300000, 'bounded timeout');
  assert.throws(() => parseCheckList(JSON.stringify({ schema: 1, checks: [] })), /Invalid/);
  assert.throws(
    () => parseCheckList(JSON.stringify({ schema: 1, checks: [{ id: 'a b', command: ['x'], cwd: '/' }] })),
    /Invalid/,
  );
  const report = JSON.stringify({
    checks: [
      {
        id: 'stock-feedback',
        criterion: 'Update visible available stock.',
        expected: '5 available, then 4',
        passed: false,
        actual: '5 in stock',
      },
    ],
  });
  let runs = 0;
  const execute = async ({ command }) => {
    runs++;
    return command[1] === 't.mjs'
      ? { status: 'passed', exitCode: 0, output: 'ok' }
      : { status: 'failed', exitCode: 1, output: report };
  };
  const result = await runRequiredChecks(checks, { execute });
  assert.equal(result.passed, false);
  assert.deepEqual(
    result.checks.map(c => [c.id, c.passed]),
    [
      ['test', true],
      ['product', false],
    ],
  );
  assert.match(result.checks[1].detail, /stock-feedback.*5 available, then 4/);
  const input = new PassThrough(),
    output = new PassThrough(),
    replies = [];
  output.on('data', d =>
    replies.push(
      ...String(d)
        .trim()
        .split('\n')
        .map(l => JSON.parse(l)),
    ),
  );
  serveRequiredChecks(checks, { input, output, execute });
  const send = m => input.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'),
    settle = () => new Promise(r => setTimeout(r, 30));
  send({ id: 1, method: 'tools/list' });
  await settle();
  assert.equal(replies.at(-1).result.tools[0].name, REQUIRED_CHECK_TOOL);
  assert.deepEqual(replies.at(-1).result.tools[0].annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  send({ id: 2, method: 'tools/call', params: { name: REQUIRED_CHECK_TOOL, arguments: { command: 'rm -rf /' } } });
  await settle();
  assert.equal(replies.at(-1).error.code, -32602, 'no arguments accepted');
  for (let i = 0; i < MAX_REQUIRED_CHECK_RUNS; i++) {
    send({ id: 10 + i, method: 'tools/call', params: { name: REQUIRED_CHECK_TOOL, arguments: {} } });
    await settle();
  }
  assert.equal(JSON.parse(replies.at(-1).result.content[0].text).passed, false);
  send({ id: 99, method: 'tools/call', params: { name: REQUIRED_CHECK_TOOL, arguments: {} } });
  await settle();
  assert.equal(replies.at(-1).result.isError, true);
  assert.match(replies.at(-1).result.content[0].text, /run limit reached/);
  input.end();
});
test('the harness gives a Claude native repair the trusted required checks and tells it to run them', async t => {
  const { createTask, runTask } = await import('../scripts/chalko/harness.mjs');
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-required-harness-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(join(root, 'unrelated.mjs'), 'export const UNRELATED_MARKER=1;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(1)'] }] }),
  );
  const s = await createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy: 'native',
    concurrency: 1,
    maxAgentCalls: 6,
    maxIterations: 1,
  });
  let repair = null;
  const invokeAgent = async o => {
    if (o.readOnly === false) {
      repair = { options: o, list: JSON.parse(await readFile(o.requiredChecksFile, 'utf8')) };
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: 'done',
      };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 1, outputTokens: 1 },
      exitCode: 0,
      text: JSON.stringify({
        findings: paths.includes('app.mjs')
          ? [
              {
                title: 'Wrong answer',
                severity: 'high',
                path: 'app.mjs',
                line: 1,
                expected: '43',
                actual: '42',
                reproduction: ['run'],
                evidence: ['app.mjs:1'],
              },
            ]
          : [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'x',
      }),
    };
  };
  await runTask(s, { invokeAgent });
  assert.ok(repair, 'a native repair ran');
  assert.deepEqual(
    repair.list.checks.map(c => [c.id, c.command]),
    [['contract', [process.execPath, '-e', 'process.exit(1)']]],
  );
  assert.match(repair.options.prompt, /run_required_checks tool after your edits/);
  assert.match(repair.options.prompt, /The first items are failing required checks/);
  // The native session reads other files with its tools; only the files the findings point at are inlined, which keeps cache-read tokens down.
  assert.match(repair.options.prompt, /export const answer=42;/);
  assert.doesNotMatch(repair.options.prompt, /UNRELATED_MARKER/);
  assert.match(repair.options.prompt, /read any other repository file with your file tools/);
});
test('more than twelve required checks all reach the tool, and a list that left some out never reports all passed', async () => {
  const { MAX_CHECKS } = await import('../scripts/chalko/required-check-server.mjs');
  const many = Array.from({ length: 13 }, (_, i) => ({ id: 'c' + i, command: ['node', 'c' + i + '.mjs'], cwd: '/p' }));
  assert.equal(
    parseCheckList(JSON.stringify({ schema: 1, checks: many })).length,
    13,
    'the thirteenth check is no longer dropped',
  );
  assert.ok(MAX_CHECKS >= 64);
  const partial = parseCheckList(JSON.stringify({ schema: 1, checks: many.slice(0, 2), omitted: ['c2', 'c3'] }));
  const result = await runRequiredChecks(partial, {
    execute: async () => ({ status: 'passed', exitCode: 0, output: '' }),
  });
  assert.equal(result.passed, false, 'checks it did not run keep it from passing');
  assert.deepEqual(result.notRun, ['c2', 'c3']);
});
test('the server runs real commands from its check list over stdio', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chalko-required-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const list = join(dir, 'checks.json');
  await writeFile(
    list,
    JSON.stringify({
      schema: 1,
      checks: [
        { id: 'passes', command: [process.execPath, '-e', 'console.log("fine")'], cwd: dir },
        {
          id: 'fails',
          command: [
            process.execPath,
            '-e',
            'console.log("line one");console.log("AssertionError: expected 4, got 5");process.exit(1)',
          ],
          cwd: dir,
        },
      ],
    }),
  );
  const child = spawn(process.execPath, [server, list], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const reply = new Promise((ok, no) => {
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      const line = buf.split('\n').find(l => l.includes('"id":7'));
      if (line) ok(JSON.parse(line));
    });
    child.on('exit', c => no(Error('exited ' + c)));
  });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: REQUIRED_CHECK_TOOL, arguments: {} },
    }) + '\n',
  );
  const result = JSON.parse((await reply).result.content[0].text);
  assert.deepEqual(
    result.checks.map(c => [c.id, c.passed]),
    [
      ['passes', true],
      ['fails', false],
    ],
  );
  assert.match(result.checks[1].detail, /AssertionError: expected 4, got 5/);
});
test('an overlapping MCP required-check call cannot start work or spend the next run', async t => {
  const input = new PassThrough();
  const output = new PassThrough();
  const first = Promise.withResolvers();
  let calls = 0;
  const success = { status: 'passed', exitCode: 0 };
  const lines = serveRequiredChecks([{ id: 'test', command: ['node', 'test.mjs'], cwd: '/p' }], {
    input,
    output,
    execute: async () => (++calls === 1 ? first.promise : success),
  });
  t.after(() => lines.close());
  const send = id => {
    const params = { name: REQUIRED_CHECK_TOOL, arguments: {} };
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id, params }) + '\n');
  };
  const reply = () => new Promise(resolve => output.once('data', chunk => resolve(JSON.parse(chunk))));
  const rejected = reply();
  send(1);
  send(2);
  const busy = await rejected;
  assert.equal(busy.id, 2);
  assert.equal(busy.result.isError, true);
  assert.equal(calls, 1);
  const pending = reply();
  first.resolve(success);
  assert.equal((await pending).id, 1);
  for (let id = 3; id <= MAX_REQUIRED_CHECK_RUNS + 1; id++) {
    const next = reply();
    send(id);
    const response = await next;
    assert.equal(response.id, id);
    assert.equal(response.result.isError, false);
  }
  assert.equal(calls, MAX_REQUIRED_CHECK_RUNS);
});
