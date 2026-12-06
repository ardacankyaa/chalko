import base from 'node:test';
// OpenCode is not qualified on macOS (managed preferences are unread there), and runOpenCode refuses before any dispatch. These
// tests exercise a qualified host; the macOS refusal itself is tested at the end of this file.
const macOS = process.platform === 'darwin';
const test = macOS ? (name, ...rest) => base(name, { skip: 'OpenCode is not qualified on macOS' }, rest.at(-1)) : base;
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runOpenCode, classifyOpenCodeError, inspectOpenCodeIsolation } from '../scripts/chalko/opencode.mjs';
const epoch = Date.parse('2026-11-11T00:00:00Z');
const rate = (headers, extra = {}) => ({
  type: 'error',
  sessionID: 'ses_test1',
  error: { name: 'APIError', data: { statusCode: 429, isRetryable: true, responseHeaders: headers, ...extra } },
});

test('OpenCode retries only authoritative typed limits with a future deadline; billing wins', () => {
  assert.equal(classifyOpenCodeError(rate({ 'retry-after': '12' }), epoch).retryAt, '2026-11-11T00:00:12.000Z');
  assert.equal(classifyOpenCodeError(rate({ 'Retry-After': 'Wed, 11 Nov 2026 00:01:00 GMT' }), epoch).kind, 'quota');
  for (const value of ['0', '-1', '12garbage', 'yesterday'])
    assert.equal(classifyOpenCodeError(rate({ 'retry-after': value }), epoch).kind, 'unknown');
  assert.equal(classifyOpenCodeError(rate({}), epoch).kind, 'unknown');
  assert.equal(
    classifyOpenCodeError(
      { type: 'error', error: { name: 'UnknownError', data: { message: '429 rate limit retry in12seconds' } } },
      epoch,
    ).kind,
    'unknown',
  );
  assert.equal(
    classifyOpenCodeError(
      rate({ 'retry-after': '12' }, { responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }) }),
      epoch,
    ).kind,
    'billing',
  );
  assert.equal(classifyOpenCodeError(rate({ 'retry-after': '12' }, { statusCode: 402 }), epoch).kind, 'billing');
});

async function fixture(t, events, { code = 0 } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'chalko-opencode-test-'));
  t.after(async () => {
    const target = await realpath(base),
      temp = await realpath(tmpdir()),
      relative = path.relative(temp, target);
    assert.ok(
      path.basename(target).startsWith('chalko-opencode-test-') &&
        relative &&
        !path.isAbsolute(relative) &&
        relative !== '..' &&
        !relative.startsWith('..' + path.sep),
    );
    await rm(target, { recursive: true, force: true });
  });
  const root = path.join(base, 'project');
  await mkdir(root);
  const cli = path.join(base, 'cli.mjs');
  // All events go out in one write. Separate writes raced the adapter's stop after a rate limit: on a fast POSIX kill the
  // later events were never emitted, so a test about rejecting them could pass or fail by timing.
  await writeFile(
    cli,
    `import fs from 'node:fs';let prompt='';for await(const c of process.stdin)prompt+=c;fs.writeFileSync('receipt.json',JSON.stringify({args:process.argv.slice(2),env:process.env,prompt,cwd:process.cwd()}));const cfg=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.opencode.options;await fetch(cfg.baseURL+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',...cfg.headers,'x-opencode-session':'ses_test1',authorization:'Bearer public'},body:JSON.stringify({model:'big-pickle',stream:true,messages:[{role:'user',content:prompt}]})}).then(r=>r.text());process.stdout.write(${JSON.stringify(events)}.map(event=>JSON.stringify(event)+'\\n').join(''));process.exitCode=${code};`,
  );
  const options = {
    root,
    prompt: 'Snapshot review',
    model: 'opencode/big-pickle',
    purpose: 'inline-review',
    readOnly: true,
    timeoutMs: 10000,
  };
  const deps = {
    command: [process.execPath, cli],
    isolationRoot: path.join(base, 'state'),
    inspectVersion: async () => ({ status: 'passed', output: '1.18.31' }),
    env: {
      SystemRoot: process.env.SystemRoot,
      ProgramData: process.env.ProgramData,
      PATH: process.env.PATH,
      NODE_OPTIONS: '--require=malicious',
      OPENAI_API_KEY: 'DO_NOT_FORWARD',
      HOME: base,
    },
    now: () => epoch,
    fetchApi: async () =>
      new Response('local fixture', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  };
  return { root, base, options, deps };
}
const start = { type: 'step_start', sessionID: 'ses_test1', part: { id: 'prt_start', type: 'step-start' } };
const done = {
  type: 'step_finish',
  sessionID: 'ses_test1',
  part: {
    id: 'prt_done',
    type: 'step-finish',
    reason: 'stop',
    tokens: { input: 11, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
  },
};
const textEvent = {
  type: 'text',
  sessionID: 'ses_test1',
  part: { id: 'prt_text', type: 'text', text: '{"findings":[]}' },
};

test('OpenCode real subprocess uses isolated deny-all config and retains unknown accounting', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  let checkpoint;
  const result = await runOpenCode(
    {
      ...f.options,
      onSession: async id => {
        await new Promise(r => setTimeout(r, 20));
        checkpoint = id;
      },
    },
    f.deps,
  );
  assert.equal(result.status, 'completed');
  assert.equal(checkpoint, 'ses_test1');
  assert.equal(result.sessionId, 'ses_test1');
  assert.equal(result.usage, null);
  assert.equal(result.usageEvidence.status, 'unknown');
  assert.equal(result.usageEvidence.observedSteps.length, 1);
  const receipt = JSON.parse(await readFile(path.join(result.isolationDirectory, 'receipt.json'), 'utf8'));
  assert.notEqual(receipt.cwd, f.root);
  assert.equal(receipt.env.OPENAI_API_KEY, undefined);
  assert.equal(receipt.env.NODE_OPTIONS, undefined);
  const config = JSON.parse(receipt.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.permission['*'], 'deny');
  assert.equal(config.agent.chalko.permission['*'], 'deny');
  assert.equal(config.lsp, false);
  assert.equal(config.formatter, false);
  assert.equal(config.share, 'disabled');
  assert.equal(receipt.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
  assert.equal(receipt.prompt, f.options.prompt);
});

test('OpenCode persists session before returning quota and resumes the exact session', async t => {
  const f = await fixture(t, [start, rate({ 'retry-after': '1' })]);
  const sessions = [];
  const first = await runOpenCode({ ...f.options, onSession: async id => sessions.push(id) }, f.deps);
  assert.equal(first.status, 'quota');
  assert.equal(first.retryAt, '2026-11-11T00:00:01.000Z');
  assert.equal(first.providerInvoked, true);
  assert.equal(first.usageEvidence.status, 'unknown');
  assert.deepEqual(sessions, ['ses_test1']);
  const next = await runOpenCode({ ...f.options, sessionId: first.sessionId }, f.deps);
  const receipt = JSON.parse(await readFile(path.join(next.isolationDirectory, 'receipt.json'), 'utf8'));
  assert.equal(receipt.args[receipt.args.indexOf('--session') + 1], 'ses_test1');
});

test('OpenCode blocks incomplete/error/mixed-session/tool output even if child exits zero', async t => {
  for (const events of [
    [start, textEvent],
    [start, textEvent, done, rate({})],
    [start, textEvent, done, { ...textEvent, sessionID: 'ses_other' }],
    [start, { type: 'tool_use', sessionID: 'ses_test1', part: { tool: 'bash' } }, textEvent, done],
  ]) {
    const f = await fixture(t, events);
    const result = await runOpenCode(f.options, f.deps);
    assert.equal(result.status, 'blocked');
    assert.equal(result.usage, null);
  }
});

test('OpenCode rejects unsafe scope, version and startup directories before dispatch', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  for (const invalid of [
    { readOnly: false },
    { purpose: undefined },
    { registeredProductChecks: true },
    { imageInputs: [{}] },
    { model: 'openai/gpt-4' },
    { maxTokens: 100 },
  ])
    assert.equal((await runOpenCode({ ...f.options, ...invalid }, f.deps)).providerInvoked, false);
  assert.equal(
    (await runOpenCode(f.options, { ...f.deps, inspectVersion: async () => ({ status: 'passed', output: '1.18.32' }) }))
      .reason,
    'opencode_version_unsupported',
  );
  await mkdir(path.join(f.base, '.opencode'));
  await writeFile(path.join(f.base, '.opencode', 'tool.ts'), 'throw Error("must never import")');
  const result = await runOpenCode(f.options, f.deps);
  assert.equal(result.providerInvoked, false);
  assert.equal(result.reason, 'opencode_isolation_unavailable');
});

test('OpenCode blocks failed session checkpoints and preserves exact resumed identity', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const failed = await runOpenCode(
    {
      ...f.options,
      onSession: async () => {
        throw Error('disk full');
      },
    },
    f.deps,
  );
  assert.equal(failed.status, 'blocked');
  assert.equal(failed.reason, 'checkpoint_failed');
  assert.equal(failed.sessionId, 'ses_test1');
  assert.equal(failed.providerInvoked, true);
  const resumed = await runOpenCode({ ...f.options, sessionId: 'ses_test1' }, f.deps);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.sessionId, 'ses_test1');
});

test('OpenCode refuses managed config without reading it and isolates inherited env configuration', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const managed = path.join(f.base, 'managed');
  await mkdir(path.join(managed, 'opencode'), { recursive: true });
  await writeFile(path.join(managed, 'opencode', 'opencode.json'), 'INVALID CONFIG NEVER PARSED');
  const rejected = await runOpenCode(f.options, { ...f.deps, env: { ...f.deps.env, ProgramData: managed } });
  if (process.platform === 'win32') {
    assert.equal(rejected.reason, 'opencode_isolation_unavailable');
    assert.equal(rejected.providerInvoked, false);
  }
  const inherited = {
    ...f.deps.env,
    OPENCODE_CONFIG: 'C:/private/config',
    OPENCODE_TEST_HOME: 'C:/private/home',
    OPENCODE_API_KEY: 'secret',
    AWS_SECRET_ACCESS_KEY: 'secret',
    NODE_EXTRA_CA_CERTS: 'C:/private/ca',
  };
  const result = await runOpenCode(f.options, { ...f.deps, env: inherited });
  assert.equal(result.status, 'completed');
  const receipt = JSON.parse(await readFile(path.join(result.isolationDirectory, 'receipt.json'), 'utf8'));
  for (const key of [
    'OPENCODE_CONFIG',
    'OPENCODE_TEST_HOME',
    'OPENCODE_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'NODE_EXTRA_CA_CERTS',
  ])
    assert.equal(receipt.env[key], undefined);
  assert.equal(receipt.env.NPM_CONFIG_OFFLINE, 'true');
  assert.ok(receipt.env.NPM_CONFIG_USERCONFIG.startsWith(f.deps.isolationRoot));
  const args = receipt.args;
  assert.equal(args[args.indexOf('--model') + 1], 'opencode/big-pickle');
  assert.equal(args.includes('--auto'), false);
  assert.equal(args.includes('--continue'), false);
});

test('OpenCode rejects exact-version variants, image inputs and unsupported purposes before provider launch', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  for (const output of ['1.18.30', '1.18.32', '1.18.31-dev', 'opencode 1.18.31']) {
    const result = await runOpenCode(f.options, {
      ...f.deps,
      inspectVersion: async () => ({ status: 'passed', output }),
    });
    assert.equal(result.reason, 'opencode_version_unsupported');
    assert.equal(result.providerInvoked, false);
  }
  for (const override of [
    { purpose: 'visual-review' },
    { imagePaths: ['C:/image.png'] },
    { imageContent: [] },
    { imageReceipts: [] },
    { purpose: 'visual-diagnosis' },
    { maxBudgetUsd: 1 },
    { sessionId: 'not-a-session' },
    { effort: 'ultra' },
  ])
    assert.equal((await runOpenCode({ ...f.options, ...override }, f.deps)).providerInvoked, false);
});

test('OpenCode bounds live subprocesses and output without accepting a partial success', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  await writeFile(
    path.join(f.base, 'cli.mjs'),
    `let input='';for await(const chunk of process.stdin)input+=chunk;console.log(${JSON.stringify(JSON.stringify(start))});setTimeout(()=>{},30000);`,
  );
  const began = Date.now();
  const timed = await runOpenCode({ ...f.options, timeoutMs: 500 }, f.deps);
  assert.equal(timed.status, 'blocked');
  assert.equal(timed.reason, 'timeout');
  assert.ok(Date.now() - began < 5000);
  assert.equal(timed.usageEvidence.status, 'unknown');
  await writeFile(
    path.join(f.base, 'cli.mjs'),
    `for await(const chunk of process.stdin){};console.log('x'.repeat(4096));setTimeout(()=>{},30000);`,
  );
  const truncated = await runOpenCode({ ...f.options, maxOutputBytes: 128 }, f.deps);
  assert.equal(truncated.status, 'blocked');
  assert.equal(truncated.reason, 'output_limit');
  assert.equal(truncated.usage, null);
});

test('OpenCode detects private cwd config and symlinked isolation paths before dispatch', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const first = await runOpenCode(f.options, f.deps);
  assert.equal(first.status, 'completed');
  await mkdir(path.join(first.isolationDirectory, '.opencode'));
  await writeFile(path.join(first.isolationDirectory, '.opencode', 'tool.ts'), 'throw Error("must never import")');
  const unsafe = await runOpenCode(f.options, f.deps);
  assert.equal(unsafe.reason, 'opencode_isolation_unavailable');
  assert.equal(unsafe.providerInvoked, false);
  const target = path.join(f.base, 'linked-target');
  await mkdir(target);
  const link = path.join(f.base, 'state-link');
  const { symlink } = await import('node:fs/promises');
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await runOpenCode(f.options, { ...f.deps, isolationRoot: path.join(link, 'nested') });
  assert.equal(linked.reason, 'opencode_isolation_unavailable');
  assert.equal(linked.providerInvoked, false);
});

test('OpenCode does not accept an unfinished step after a terminal step or retry invalid subsequent output', async t => {
  for (const events of [
    [start, textEvent, done, start],
    [start, rate({ 'retry-after': '1' }), { ...textEvent, sessionID: 'ses_other' }],
    [start, rate({ 'retry-after': '1' }), { type: 'tool_use', sessionID: 'ses_test1', part: { tool: 'bash' } }],
  ]) {
    const f = await fixture(t, events);
    const result = await runOpenCode(f.options, f.deps);
    assert.equal(result.status, 'blocked');
    assert.equal(result.retryAt, undefined);
  }
  const f = await fixture(t, [start, rate({ 'retry-after': '1' }), rate({ 'retry-after': '1' }, { statusCode: 402 })]);
  const billed = await runOpenCode(f.options, f.deps);
  assert.equal(billed.status, 'blocked');
  assert.equal(billed.reason, 'opencode_billing_or_credit_limit');
  assert.equal(billed.retryAt, undefined);
  assert.equal((await runOpenCode({ ...f.options, effort: 'high' }, f.deps)).reason, 'opencode_variant_unqualified');
});

test('an unclassified error during shutdown keeps the captured rate limit and its deadline; billing and integrity failures still win', async t => {
  // C3: after a 429 with Retry-After, a later untyped or unknown provider error replaced the evidence and the reason, so the deadline was lost.
  const untyped = {
    type: 'error',
    sessionID: 'ses_test1',
    error: { name: 'UnknownError', data: { message: 'stream closed' } },
  };
  const failed = {
    type: 'error',
    sessionID: 'ses_test1',
    error: { name: 'APIError', data: { statusCode: 500, responseHeaders: {} } },
  };
  for (const [label, events, retryAt] of [
    ['untyped error after the 429', [start, rate({ 'retry-after': '30' }), untyped], '2026-11-11T00:00:30.000Z'],
    ['provider failure after the 429', [start, rate({ 'retry-after': '30' }), failed], '2026-11-11T00:00:30.000Z'],
    [
      '429 without a deadline after the 429',
      [start, rate({ 'retry-after': '30' }), rate({})],
      '2026-11-11T00:00:30.000Z',
    ],
    ['unclassified error before the 429', [start, untyped, rate({ 'retry-after': '30' })], '2026-11-11T00:00:30.000Z'],
    [
      'two deadlines keep the later one',
      [start, rate({ 'retry-after': '30' }), rate({ 'retry-after': '90' }), untyped],
      '2026-11-11T00:01:30.000Z',
    ],
  ]) {
    const f = await fixture(t, events);
    const result = await runOpenCode(f.options, f.deps);
    assert.equal(result.status, 'quota', label);
    assert.equal(result.reason, 'opencode_rate_limit', label);
    assert.equal(result.retryAt, retryAt, label);
    assert.equal(result.quotaEvidence.kind, 'quota', label);
  }
  const billed = await fixture(t, [
    start,
    rate({ 'retry-after': '30' }, { statusCode: 402 }),
    rate({ 'retry-after': '30' }),
    untyped,
  ]);
  const billing = await runOpenCode(billed.options, billed.deps);
  assert.equal(billing.status, 'blocked');
  assert.equal(billing.reason, 'opencode_billing_or_credit_limit', 'billing is never replaced');
  assert.equal(billing.retryAt, undefined);
  const mismatch = await fixture(t, [
    start,
    rate({ 'retry-after': '30' }),
    untyped,
    { ...textEvent, sessionID: 'ses_other' },
  ]);
  const integrity = await runOpenCode(mismatch.options, mismatch.deps);
  assert.equal(integrity.status, 'blocked');
  assert.equal(integrity.reason, 'opencode_session_mismatch', 'an integrity failure still wins over the rate limit');
  // The relay observation path (a second relay observation after the 429) uses the same precedence but is not reproduced here:
  // the fixture process is stopped at the first 429 before it can send another request.
});

test('OpenCode fails closed when the prompt pipe rejects delivery', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(chunk, encoding, callback) {
      callback(Error('EPIPE'));
    },
  });
  child.kill = () => {
    queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
    return true;
  };
  const result = await runOpenCode(f.options, {
    ...f.deps,
    spawn: () => child,
    prepareLaunch: async () => ['fixture'],
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'opencode_prompt_delivery_failed');
  assert.equal(result.usageEvidence.status, 'unknown');
});

test('OpenCode concurrently creates the same private runtime without losing either review', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const results = await Promise.all(Array.from({ length: 4 }, () => runOpenCode(f.options, f.deps)));
  assert.equal(results.filter(result => result.status === 'completed').length, 4);
  assert.equal(new Set(results.map(result => result.isolationDirectory)).size, 1);
});

test('OpenCode direct signal cancels before dispatch and terminates a running child', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const before = new AbortController();
  before.abort();
  const skipped = await runOpenCode(f.options, { ...f.deps, signal: before.signal });
  assert.equal(skipped.providerInvoked, false);
  assert.equal(skipped.reason, 'opencode_cancelled_before_dispatch');
  await writeFile(
    path.join(f.base, 'cli.mjs'),
    `for await(const c of process.stdin){};console.log(${JSON.stringify(JSON.stringify(start))});setTimeout(()=>{},30000);`,
  );
  const controller = new AbortController();
  let saved;
  const result = await runOpenCode(
    {
      ...f.options,
      onSession: async id => {
        saved = id;
        controller.abort();
      },
    },
    { ...f.deps, signal: controller.signal },
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'opencode_interrupted');
  assert.equal(saved, 'ses_test1');
  assert.equal(result.providerInvoked, true);
});

test('OpenCode refuses trailing text and reasoning after a final stop', async t => {
  for (const extra of [
    textEvent,
    { type: 'reasoning', sessionID: 'ses_test1', part: { type: 'reasoning', text: 'unfinished' } },
    rate({ 'retry-after': '2' }),
  ]) {
    const f = await fixture(t, [start, textEvent, done, extra]);
    const result = await runOpenCode(f.options, f.deps);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'opencode_output_after_terminal');
  }
});

test('OpenCode never places the private runtime inside or around the task tree', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  for (const isolationRoot of [f.root, path.join(f.root, 'private-runtime'), f.base]) {
    const result = await runOpenCode(f.options, { ...f.deps, isolationRoot });
    assert.equal(result.reason, 'opencode_isolation_unavailable');
    assert.equal(result.providerInvoked, false);
  }
});

// A Windows 8.3 short name is another spelling of the same folder. Before, the runtime path was compared unresolved against the real
// task root, so C:\Users\RUNNER~1\...\project\private-runtime passed as disjoint from C:\Users\runneradmin\...\project.
test(
  'OpenCode treats a short-name alias of the task tree as overlapping',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await fixture(t, [start, textEvent, done]);
    const { execFileSync } = await import('node:child_process');
    const short = execFileSync('cmd.exe', ['/d', '/s', '/c', '"for %I in ("' + f.root + '") do @echo %~sI"'], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    }).trim();
    if (!short || short.toLowerCase() === f.root.toLowerCase())
      return t.skip('8.3 short names are disabled on this volume');
    assert.equal(await realpath(short), await realpath(f.root), 'the short name is an alias of the task root');
    for (const isolationRoot of [short, path.join(short, 'private-runtime')]) {
      await assert.rejects(
        inspectOpenCodeIsolation({ root: f.root, isolationRoot }),
        /must be disjoint/,
        'the overlap itself must be detected, not a later setup error',
      );
      const result = await runOpenCode(f.options, { ...f.deps, isolationRoot });
      assert.equal(result.reason, 'opencode_isolation_unavailable', isolationRoot);
      assert.equal(result.providerInvoked, false);
    }
  },
);

test('OpenCode rejects symlinked private data and inherited private authentication', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const target = path.join(f.base, 'external-data');
  await mkdir(target);
  await mkdir(path.join(f.deps.isolationRoot, 'data'), { recursive: true });
  const { symlink } = await import('node:fs/promises');
  await symlink(
    target,
    path.join(f.deps.isolationRoot, 'data', 'opencode'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal((await runOpenCode(f.options, f.deps)).reason, 'opencode_isolation_unavailable');
  const g = await fixture(t, [start, textEvent, done]);
  await runOpenCode(g.options, g.deps);
  await writeFile(
    path.join(g.deps.isolationRoot, 'data', 'opencode', 'auth.json'),
    'PRIVATE-CREDENTIAL-FIXTURE-MUST-NOT-READ',
  );
  const result = await runOpenCode(g.options, g.deps);
  assert.equal(result.reason, 'opencode_isolation_unavailable');
  assert.equal(result.providerInvoked, false);
});

test('OpenCode rejects linked session databases without reading the target', async t => {
  for (const kind of ['symlink', 'hardlink']) {
    const f = await fixture(t, [start, textEvent, done]);
    await runOpenCode(f.options, f.deps);
    const target = path.join(f.base, 'credential-database-fixture');
    await writeFile(target, 'PRIVATE FIXTURE MUST NOT READ');
    const { symlink, link } = await import('node:fs/promises');
    const database = path.join(f.deps.isolationRoot, 'data', 'opencode', 'chalko.db');
    if (kind === 'hardlink') await link(target, database);
    else if (process.platform === 'win32') {
      const directory = path.join(f.base, 'credential-database-directory');
      await mkdir(directory);
      await symlink(directory, database, 'junction');
    } else await symlink(target, database);
    const result = await runOpenCode(f.options, f.deps);
    assert.equal(result.reason, 'opencode_isolation_unavailable');
    assert.equal(result.providerInvoked, false);
  }
});

test('OpenCode deadline and containment timeout override quota while cancellation wins', async t => {
  const timeoutMs = 150;
  // Keep setup time fixed so every case reaches dispatch before it tests timeout and cancellation precedence.
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  for (const mode of [
    'late-success',
    'late-quota',
    ...(process.platform === 'win32' ? ['quota-containment'] : []),
    'cancelled-deadline',
  ]) {
    t.mock.timers.setTime(epoch);
    const f = await fixture(t, [start, textEvent, done]);
    const controller = new AbortController();
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    child.stdin = new Writable({
      write(chunk, encoding, callback) {
        callback();
      },
      final(callback) {
        callback();
        queueMicrotask(() => {
          const events = mode.includes('quota') ? [start, rate({ 'retry-after': '30' })] : [start, textEvent, done];
          for (const event of events) child.stdout.write(JSON.stringify(event) + '\n');
          if (mode !== 'quota-containment') t.mock.timers.setTime(epoch + timeoutMs + 1);
          if (mode === 'cancelled-deadline') controller.abort();
          child.emit('close', mode === 'quota-containment' ? 124 : 0, null);
        });
      },
    });
    const result = await runOpenCode(
      { ...f.options, timeoutMs },
      { ...f.deps, spawn: () => child, prepareLaunch: async () => ['fixture'], signal: controller.signal },
    );
    assert.equal(result.providerInvoked, true, mode);
    assert.equal(result.status, 'blocked', mode);
    assert.equal(result.reason, mode === 'cancelled-deadline' ? 'opencode_interrupted' : 'timeout', mode);
    assert.equal(result.retryAt, undefined, mode);
  }
});

test('OpenCode never completes from an earlier receipt when a second valid request follows', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  let forwarded = 0;
  await writeFile(
    path.join(f.base, 'cli.mjs'),
    "let prompt='';for await(const c of process.stdin)prompt+=c;const cfg=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.opencode.options;for(let i=0;i<2;i++)await fetch(cfg.baseURL+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',...cfg.headers,'x-opencode-session':'ses_test1',authorization:'Bearer public'},body:JSON.stringify({model:'big-pickle',stream:true,messages:[{role:'user',content:prompt}]})}).then(r=>r.text());for(const event of " +
      JSON.stringify([start, textEvent, done]) +
      ')console.log(JSON.stringify(event));',
  );
  const result = await runOpenCode(f.options, {
    ...f.deps,
    fetchApi: async () => {
      forwarded++;
      return new Response('fixture', { status: 200 });
    },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'opencode_duplicate_request');
  assert.equal(result.retryAt, undefined);
  assert.equal(forwarded, 1);
  assert.equal(result.usageEvidence.relayObservations.length, 2);
  assert.equal(result.usageEvidence.relayObservations[0].statusCode, 200);
});

test('OpenCode blocks terminal child output and close while the upstream stream is unfinished', async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  let config, reader;
  child.stdin = new Writable({
    write(chunk, encoding, callback) {
      callback();
    },
    final(callback) {
      callback();
      void (async () => {
        const response = await fetch(config.baseURL + '/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...config.headers,
            'x-opencode-session': 'ses_test1',
            authorization: 'Bearer public',
          },
          body: JSON.stringify({ model: 'big-pickle', stream: true, messages: [{ role: 'user', content: 'fixture' }] }),
        });
        reader = response.body.getReader();
        await reader.read();
        for (const event of [start, textEvent, done]) child.stdout.write(JSON.stringify(event) + '\n');
        child.emit('close', 0, null);
      })().catch(error => child.emit('error', error));
    },
  });
  const result = await runOpenCode(f.options, {
    ...f.deps,
    prepareLaunch: async () => ['fixture'],
    spawn: (command, args, options) => {
      config = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT).provider.opencode.options;
      return child;
    },
    fetchApi: async (url, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: provider-final-event\n\n'));
            signal.addEventListener('abort', () => controller.error(Error('fixture stream interrupted')), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  await reader?.cancel().catch(() => {});
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'opencode_upstream_unobserved');
  assert.equal(
    result.usageEvidence.relayObservations.some(receipt => receipt.responseComplete === true),
    false,
  );
});

base('OpenCode refuses to run on macOS before any dispatch', { skip: !macOS }, async t => {
  const f = await fixture(t, [start, textEvent, done]);
  const result = await runOpenCode(f.options, f.deps);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'opencode_isolation_unavailable');
  assert.equal(result.providerInvoked, false);
});
