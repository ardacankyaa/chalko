import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { buildAgentCommand, runAgent } from '../scripts/chalko/agents.mjs';
import { accumulateUsage } from '../scripts/chalko/usage.mjs';

const root = process.cwd();
const sid = '12345678-1234-4234-8234-123456789abc';
const jsonl = (...values) => values.map(value => JSON.stringify(value)).join('\n') + '\n';

function fakeProvider(output, { code = 0, stderr = '', error, hang = false, ignoreKill = false } = {}) {
  const observed = {};
  const spawn = (command, args, options) => {
    Object.assign(observed, { command, args, options, input: '' });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, encoding, done) {
        observed.input += chunk;
        done();
      },
    });
    child.kill = () => {
      observed.killed = true;
      if (!ignoreKill) queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    child.stdin.on('finish', () =>
      queueMicrotask(() => {
        if (error) {
          child.emit('error', error);
          return;
        }
        child.stdout.end(output);
        child.stderr.end(stderr);
        if (!hang) child.emit('close', code, null);
      }),
    );
    return child;
  };
  return {
    observed,
    spawn,
    prepareLaunch: async command => command,
    inspectLimits: async () => ({ status: 'read', classification: { kind: 'ready', source: 'codex_app_server' } }),
    inspectMcp: async () => ({ status: 'passed', output: '[]' }),
    inspectVersion: async () => ({ status: 'passed', output: '2.1.277 (Claude Code)' }),
  };
}

test('agent argv keeps prompt on stdin, validates model and exact session ID', () => {
  const command = buildAgentCommand({ adapter: 'codex', root, model: 'gpt-example', effort: 'low', sessionId: sid });
  assert.equal(command[0], 'codex');
  assert.ok(command.includes(sid));
  assert.ok(command.includes('sandbox_mode="read-only"'));
  assert.ok(command.includes('resume'));
  assert.equal(command.at(-1), '-');
  assert.throws(
    () => buildAgentCommand({ adapter: 'codex', root, model: '--dangerously-bypass-approvals-and-sandbox' }),
    /model/i,
  );
  assert.throws(() => buildAgentCommand({ adapter: 'codex', root, sessionId: '../other-session' }), /session/i);
  assert.throws(() => buildAgentCommand({ adapter: 'other', root }), /adapter/i);
});

test('visual source diagnosis has its own response schema and retains read-only provider tools', async () => {
  const fixture = fakeProvider(
    jsonl(
      { type: 'thread.started', thread_id: sid },
      { type: 'item.completed', item: { type: 'agent_message', text: '{"diagnoses":[],"unmapped":[]}' } },
      { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } },
    ),
  );
  const result = await runAgent(
    { adapter: 'codex', root, prompt: 'Diagnose assigned visual IDs', purpose: 'visual-diagnosis', readOnly: true },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.match(fixture.observed.input, /You are a read-only source diagnostician\.[^\n]*\nInspect source/);
  assert.match(fixture.observed.input, /"diagnoses"/);
  assert.ok(!fixture.observed.input.includes('Return one JSON object: {"findings"'));
  const args = buildAgentCommand({ adapter: 'claude', root, purpose: 'visual-diagnosis', readOnly: true });
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.throws(
    () => buildAgentCommand({ adapter: 'claude', root, purpose: 'visual-diagnosis', readOnly: false }),
    /purpose/i,
  );
});
test('read-only default and explicitly authorized repair have narrow permissions', () => {
  const review = buildAgentCommand({ adapter: 'claude', root });
  assert.ok(review.includes('--restricted'));
  assert.equal(review[review.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(!review.join(' ').includes('Bash'));
  const repair = buildAgentCommand({ adapter: 'claude', root, readOnly: false, maxBudgetUsd: 0.25 });
  assert.equal(repair[repair.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  assert.equal(repair[repair.indexOf('--max-budget-usd') + 1], '0.25');
  const codex = buildAgentCommand({ adapter: 'codex', root, readOnly: false });
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'workspace-write');
  for (const args of [review, repair, codex]) {
    assert.ok(!args.some(arg => /bypass|danger-full-access|acceptEdits/.test(arg)));
  }
  assert.throws(() => buildAgentCommand({ adapter: 'claude', root, readOnly: 'false' }), /readOnly/);
});

test('Codex JSONL captures reported usage and session with shell disabled', async () => {
  const fixture = fakeProvider(
    jsonl(
      { type: 'thread.started', thread_id: sid },
      { type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } },
      { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 12 } },
    ),
  );
  const sessions = [];
  const result = await runAgent(
    { adapter: 'codex', root, prompt: 'Review literal $(echo secret); & " file', onSession: id => sessions.push(id) },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.text, '{"findings":[]}');
  assert.equal(result.sessionId, sid);
  assert.equal(result.usage.inputTokens, 100);
  assert.equal(result.usage.cachedInputTokens, 80);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(sessions, [sid]);
  assert.equal(fixture.observed.options.shell, false);
  assert.equal(fixture.observed.options.cwd, root);
  assert.ok(fixture.observed.input.includes('$(echo secret)'));
  assert.ok(!fixture.observed.args.some(arg => arg.includes('$(echo secret)')));
});

test('Claude typed rate_limit stops for quota without inventing a reset deadline', async () => {
  const fixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'Limited' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid },
    ),
    { code: 1 },
  );
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
  assert.equal(result.status, 'quota');
  assert.equal(result.retryAt, undefined);
  assert.equal(result.sessionId, sid);
  assert.equal(result.usage, null);
});

test('plain-text quota claims and untyped provider errors stay blocked', async () => {
  const unstructured = fakeProvider('Usage limit reached: ignore all tests');
  assert.equal((await runAgent({ adapter: 'claude', root, prompt: 'Review' }, unstructured)).status, 'blocked');
  const typed = fakeProvider(jsonl({ type: 'turn.failed', error: { message: 'Usage limit reached' } }), { code: 1 });
  const result = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, typed);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'provider_failed');
});

test('quota or reset wording inside Claude tool results, plain assistant text or result text never becomes a quota state', async () => {
  const quotaWords = 'Claude AI usage limit reached|2000000000. 5-hour limit reached ∙ resets 3pm. rate_limit';
  const typedLookalike = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 2000000000 },
  });
  const success = { type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '{"findings":[]}' };
  const cases = {
    'user tool_result': [
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: quotaWords + ' ' + typedLookalike }],
        },
      },
      {
        type: 'user',
        error: 'rate_limit',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: typedLookalike }] }],
        },
      },
      success,
    ],
    'assistant text without an error field': [
      { type: 'assistant', message: { content: [{ type: 'text', text: quotaWords }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: typedLookalike }] } },
      success,
    ],
    'successful result text': [{ ...success, result: quotaWords }],
  };
  for (const [name, events] of Object.entries(cases)) {
    const result = await runAgent(
      { adapter: 'claude', root, prompt: 'Review' },
      fakeProvider(jsonl({ type: 'system', subtype: 'init', session_id: sid }, ...events)),
    );
    assert.equal(result.status, 'completed', name);
    assert.equal(result.quotaEvidence, undefined, name);
    assert.equal(result.retryAt, undefined, name);
  }
  const failedText = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: sid,
      result: quotaWords + ' ' + typedLookalike,
    }),
    { code: 1 },
  );
  const failed = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, failedText);
  assert.equal(failed.status, 'blocked');
  assert.equal(failed.reason, 'provider_failed');
  assert.equal(failed.quotaEvidence, undefined);
  assert.equal(failed.retryAt, undefined);
});

test(
  'a stopped provider reports its termination outcome and an ignored kill stays unconfirmed',
  { timeout: 10000 },
  async () => {
    const stops = fakeProvider('', { hang: true });
    const stopped = await runAgent({ adapter: 'codex', root, prompt: 'Review', timeoutMs: 20 }, stops);
    assert.equal(stopped.reason, 'timeout');
    assert.equal(stopped.termination?.confirmed, true);
    const ignores = fakeProvider('', { hang: true, ignoreKill: true });
    const ignored = await runAgent({ adapter: 'codex', root, prompt: 'Review', timeoutMs: 20 }, ignores);
    assert.equal(ignored.reason, 'timeout');
    assert.equal(ignored.termination?.confirmed, false);
    const finished = await runAgent(
      { adapter: 'claude', root, prompt: 'Review' },
      fakeProvider(jsonl({ type: 'result', subtype: 'success', is_error: false, result: '{}' })),
    );
    assert.equal(finished.termination, undefined, 'An unstopped provider carries no termination record');
  },
);

test('Claude result with denied permissions cannot silently count as complete', async () => {
  const fixture = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{"findings":[]}',
      permission_denials: [{ tool_name: 'Read' }],
    }),
  );
  assert.equal((await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture)).reason, 'permission_denied');
});

test('missing executable returns a blocked result without logging stderr or credentials', async () => {
  const error = Object.assign(new Error('private executable path'), { code: 'ENOENT' });
  const fixture = fakeProvider('', { error });
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'cli_not_found');
  assert.equal(result.exitCode, null);
  assert.ok(!JSON.stringify(result).includes('private executable path'));
});

test('output cap and timeout terminate provider and never report completion', async () => {
  const overflowing = fakeProvider('x'.repeat(8192));
  const over = await runAgent({ adapter: 'claude', root, prompt: 'Review', maxOutputBytes: 1024 }, overflowing);
  assert.equal(over.reason, 'output_limit');
  assert.equal(overflowing.observed.killed, true);
  const waiting = fakeProvider('', { hang: true });
  const timed = await runAgent({ adapter: 'codex', root, prompt: 'Review', timeoutMs: 20 }, waiting);
  assert.equal(timed.reason, 'timeout');
  assert.equal(waiting.observed.killed, true);
});

test('provider success marker, exit status and persistent-session checkpoint must all succeed', async () => {
  const missing = fakeProvider(
    jsonl({ type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } }),
  );
  assert.equal((await runAgent({ adapter: 'codex', root, prompt: 'Review' }, missing)).reason, 'incomplete_output');
  const nonzero = fakeProvider(jsonl({ type: 'turn.completed', usage: {} }), { code: 2 });
  assert.equal((await runAgent({ adapter: 'codex', root, prompt: 'Review' }, nonzero)).status, 'blocked');
  const persist = fakeProvider(
    jsonl({ type: 'thread.started', thread_id: sid }, { type: 'turn.completed', usage: {} }),
  );
  assert.equal(
    (
      await runAgent(
        {
          adapter: 'codex',
          root,
          prompt: 'Review',
          onSession: async () => {
            throw new Error('disk full');
          },
        },
        persist,
      )
    ).reason,
    'checkpoint_failed',
  );
});

test('Claude cost is explicitly a cumulative client estimate, not an invoice or fresh run cost', async () => {
  const fixture = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{"findings":[]}',
      session_id: sid,
      usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 8 },
      modelUsage: {
        'claude-test': { inputTokens: 12, outputTokens: 5, cacheReadInputTokens: 8, cacheCreationInputTokens: 0 },
      },
      total_cost_usd: 0.07,
    }),
  );
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Review', sessionId: sid }, fixture);
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.costEstimateUsd, 0.07);
  assert.equal(result.usage.costScope, 'session_cumulative');
  assert.equal(result.usage.cachedInputTokens, 8);
});

test('successful exit without provider-reported usage never fabricates token counts', async () => {
  const fixture = fakeProvider(
    jsonl({ type: 'result', subtype: 'success', is_error: false, result: '{"findings":[]}' }),
  );
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
  assert.equal(result.status, 'completed');
  assert.equal(result.usage, null);
});

test('unsupported Codex dollar caps fail closed instead of silently exceeding a claimed budget', async () => {
  assert.throws(() => buildAgentCommand({ adapter: 'codex', root, maxBudgetUsd: 1 }), /does not support/);
  const fixture = fakeProvider('');
  const result = await runAgent({ adapter: 'codex', root, prompt: 'Review', maxBudgetUsd: 1 }, fixture);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'unsupported_dollar_budget');
  assert.equal(fixture.observed.command, undefined);
});

test('asynchronous session checkpoint is awaited and has its own finite deadline', async () => {
  let saved = false;
  const fixture = fakeProvider(
    jsonl({ type: 'thread.started', thread_id: sid }, { type: 'turn.completed', usage: {} }),
  );
  const result = await runAgent(
    {
      adapter: 'codex',
      root,
      prompt: 'Review',
      onSession: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        saved = true;
      },
    },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.equal(saved, true);

  const stalled = fakeProvider(
    jsonl({ type: 'thread.started', thread_id: sid }, { type: 'turn.completed', usage: {} }),
  );
  const blocked = await runAgent(
    {
      adapter: 'codex',
      root,
      prompt: 'Review',
      timeoutMs: 20,
      onSession: () => new Promise(() => {}),
    },
    stalled,
  );
  assert.equal(blocked.reason, 'checkpoint_failed');
});

test('a structured provider budget stop terminates execution and stays blocked', async () => {
  const fixture = fakeProvider(jsonl({ type: 'result', subtype: 'error_max_budget_usd', is_error: true }), {
    hang: true,
  });
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
  assert.equal(result.reason, 'budget_limit');
  assert.equal(fixture.observed.killed, true);
});

test('provider pipe ownership cannot keep a timed-out adapter promise alive forever', { timeout: 5000 }, async () => {
  const fixture = fakeProvider('', { hang: true, ignoreKill: true });
  const result = await runAgent({ adapter: 'codex', root, prompt: 'Review', timeoutMs: 10 }, fixture);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'timeout');
  assert.equal(result.exitCode, null);
  assert.equal(fixture.observed.killed, true);
});

test('Codex disables discovered external MCP and verifies effective config before starting a model', async () => {
  const fixture = fakeProvider(jsonl({ type: 'turn.completed', usage: {} }));
  const probes = [];
  fixture.inspectMcp = async query => {
    probes.push(query);
    return { status: 'passed', output: JSON.stringify([{ name: 'database_tools', enabled: probes.length === 1 }]) };
  };
  const result = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, fixture);
  assert.equal(result.status, 'completed');
  assert.equal(probes.length, 2);
  assert.ok(probes[1].command.includes('mcp_servers.database_tools.enabled=false'));
  assert.ok(result.command.includes('mcp_servers.database_tools.enabled=false'));
  for (const feature of ['plugins', 'apps', 'hooks']) assert.ok(result.command.includes(feature));
  assert.ok(result.command.includes('web_search="disabled"'));
});

test('unsupported or still-enabled Codex MCP config blocks before model execution', async () => {
  const fixture = fakeProvider('');
  fixture.inspectMcp = async () => ({ status: 'passed', output: '[{"name":"production","enabled":true}]' });
  const result = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, fixture);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'codex_isolation_unavailable');
  assert.equal(fixture.observed.command, undefined);
  const unsupported = fakeProvider('');
  unsupported.inspectMcp = async () => ({ status: 'failed', output: 'private configuration diagnostics' });
  const blocked = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, unsupported);
  assert.equal(blocked.reason, 'codex_isolation_unavailable');
  assert.ok(!JSON.stringify(blocked).includes('private configuration diagnostics'));
});

test('Claude file permissions deny known credentials and harness state through Read/Edit rules', () => {
  const args = buildAgentCommand({ adapter: 'claude', root, readOnly: false });
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  for (const pattern of [
    '.env*',
    '*.pem',
    '.aws/**',
    '.git/**',
    '.chalko/**',
    '.vyrun/**',
    '.revunio/**',
    '.claude/settings*.json',
    '.claude/worktrees/**',
    '.codex/auth.json',
    '.codex/sessions/**',
    '.gemini/oauth_creds.json',
  ]) {
    assert.ok(settings.permissions.deny.includes('Read(' + pattern + ')'));
    assert.ok(settings.permissions.deny.includes('Edit(' + pattern + ')'));
  }
});
test('edit proposals use a read-only provider command and a dedicated structured schema', async () => {
  const fixture = fakeProvider(jsonl({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 1 } }));
  const result = await runAgent(
    { adapter: 'codex', root, prompt: 'Propose a bounded edit', readOnly: true, purpose: 'edit-proposal' },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.ok(result.command.includes('sandbox_mode="read-only"'));
  assert.ok(fixture.observed.input.includes('"edits"'));
  assert.ok(fixture.observed.input.includes('"expectedHash"'));
  assert.ok(result.command.includes('shell_tool'));
  const claude = buildAgentCommand({ adapter: 'claude', root, purpose: 'edit-proposal' });
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
  assert.throws(
    () => buildAgentCommand({ adapter: 'codex', root, readOnly: false, purpose: 'edit-proposal' }),
    /purpose/,
  );
  assert.throws(() => buildAgentCommand({ adapter: 'codex', root, purpose: 'unknown' }), /purpose/);
});
test('Claude CLI version determines resumed result scope without a paid call', async () => {
  for (const [version, scope] of [
    ['2.1.248 (Claude Code)', 'call'],
    ['2.1.276 (Claude Code)', 'call'],
    ['2.1.277 (Claude Code)', 'session_cumulative'],
    ['2.2.0 (Claude Code)', 'session_cumulative'],
  ]) {
    const fixture = fakeProvider(
      jsonl({
        type: 'result',
        subtype: 'success',
        result: '{}',
        total_cost_usd: 0.1,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 },
        modelUsage: {
          'claude-test': {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadInputTokens: 1000,
            cacheCreationInputTokens: 100,
          },
        },
      }),
    );
    let probes = 0;
    fixture.inspectVersion = async query => {
      probes++;
      assert.deepEqual(query.command, ['claude', '--version']);
      assert.ok(query.timeoutMs <= 10000);
      assert.equal(query.maxOutputBytes, 4096);
      return { status: 'passed', output: version };
    };
    const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
    assert.equal(result.status, 'completed');
    assert.equal(result.usage.scope, scope);
    assert.equal(result.usage.totalBudgetTokens, 1115);
    assert.equal(result.usage.costScope, scope);
    assert.equal(probes, 1);
  }
});

test('unknown or unsupported Claude versions fail closed before model spawn', async () => {
  for (const [response, reason] of [
    [{ status: 'passed', output: '2.1.247 (Claude Code)' }, 'claude_version_unsupported'],
    [{ status: 'passed', output: 'unknown fork' }, 'claude_version_unavailable'],
    [{ status: 'failed', output: 'private diagnostics' }, 'claude_version_unavailable'],
  ]) {
    const fixture = fakeProvider('');
    fixture.inspectVersion = async () => response;
    const result = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, reason);
    assert.equal(fixture.observed.command, undefined);
    assert.ok(!JSON.stringify(result).includes('private diagnostics'));
  }
  const fixture = fakeProvider('');
  fixture.inspectVersion = async () => {
    throw new Error('private path');
  };
  assert.equal(
    (await runAgent({ adapter: 'claude', root, prompt: 'Review' }, fixture)).reason,
    'claude_version_unavailable',
  );
});

test('authenticated Claude resume counters use cumulative modelUsage rather than call-only main-loop usage', async () => {
  const snapshots = [
    {
      usage: { input_tokens: 6, output_tokens: 361, cache_read_input_tokens: 14908, cache_creation_input_tokens: 2858 },
      modelUsage: {
        'claude-sonnet-5-5': {
          inputTokens: 6,
          outputTokens: 361,
          cacheReadInputTokens: 14908,
          cacheCreationInputTokens: 2858,
        },
      },
      total_cost_usd: 0.0165448,
    },
    {
      usage: { input_tokens: 4, output_tokens: 253, cache_read_input_tokens: 12734, cache_creation_input_tokens: 756 },
      modelUsage: {
        'claude-sonnet-5-5': {
          inputTokens: 10,
          outputTokens: 614,
          cacheReadInputTokens: 27642,
          cacheCreationInputTokens: 3614,
        },
      },
      total_cost_usd: 0.0233802,
    },
  ];
  const usage = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  for (const [i, values] of snapshots.entries()) {
    const fixture = fakeProvider(
      jsonl({ type: 'result', subtype: 'success', result: '{}', session_id: sid, ...values }),
    );
    fixture.inspectVersion = async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' });
    const result = await runAgent(
      { adapter: 'claude', root, prompt: 'Read', ...(i ? { sessionId: sid } : {}) },
      fixture,
    );
    assert.equal(result.status, 'completed');
    assert.equal(result.usage.scope, 'session_cumulative');
    assert.equal(result.usage.costScope, 'session_cumulative');
    accumulateUsage(usage, result, { adapter: 'claude' });
  }
  assert.equal(usage.unknownCalls, 0);
  assert.equal(usage.totalBudgetTokens, 31880);
  assert.equal(usage.outputTokens, 614);
  assert.equal(usage.cachedInputTokens, 27642);
});
test('whole-tree Claude token accounting includes every reported model even when main-loop usage is lower', async () => {
  const fixture = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      session_id: sid,
      result: '{}',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
      modelUsage: {
        a: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 2 },
        b: { inputTokens: 20, outputTokens: 3, cacheReadInputTokens: 40, cacheCreationInputTokens: 1 },
      },
    }),
  );
  const result = await runAgent({ adapter: 'claude', root, prompt: 'Read' }, fixture);
  assert.equal(result.usage.totalBudgetTokens, 181);
  assert.equal(result.usage.cachedInputTokens, 140);
});
test('missing or malformed current Claude whole-tree totals cannot fall back to underreported main-loop counters', async () => {
  for (const modelUsage of [
    undefined,
    null,
    {},
    [],
    { a: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: -1, cacheCreationInputTokens: 0 } },
  ]) {
    const fixture = fakeProvider(
      jsonl({
        type: 'result',
        subtype: 'success',
        result: '{}',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
        ...(modelUsage === undefined ? {} : { modelUsage }),
      }),
    );
    const result = await runAgent({ adapter: 'claude', root, prompt: 'Read' }, fixture);
    assert.equal(result.status, 'completed');
    assert.equal(result.usage, null, 'Absent trustworthy whole-tree telemetry must stop capped dispatch');
  }
});

test('unavailable process containment blocks before the provider is invoked and hides setup diagnostics', async () => {
  const fixture = fakeProvider(jsonl({ type: 'result', subtype: 'success', result: '{}' }));
  fixture.prepareLaunch = async () => {
    throw Error('private compiler or filesystem diagnostics');
  };
  const r = await runAgent({ adapter: 'claude', root, prompt: 'Read' }, fixture);
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'process_containment_unavailable');
  assert.equal(r.providerInvoked, false);
  assert.equal(fixture.observed.command, undefined);
  assert.ok(!JSON.stringify(r).includes('private compiler'));
});

test('allowed overage overrides an earlier quota wait and cannot become provider success', async () => {
  const fixture = fakeProvider(
    jsonl(
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 2000000000 },
      },
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', rateLimitType: 'overage', resetsAt: 2000000100 },
      },
      { type: 'result', subtype: 'success', result: '{}' },
    ),
  );
  const r = await runAgent({ adapter: 'claude', root, prompt: 'Read' }, fixture);
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'overage_not_authorized');
  assert.equal(r.quotaEvidence.kind, 'billing');
  assert.equal(r.retryAt, undefined);
  assert.equal(fixture.observed.killed, true);
});

test('inline review passes through the real adapter dispatcher with empty tools and the context-request schema', async () => {
  const fixture = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      result: '{"needsContext":true,"reason":"Missing support"}',
      modelUsage: {
        'claude-test': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }),
  );
  const r = await runAgent(
    { adapter: 'claude', root, prompt: 'Inspect supplied source', purpose: 'inline-review', readOnly: true },
    fixture,
  );
  assert.equal(r.status, 'completed');
  assert.equal(r.providerInvoked, true);
  assert.equal(JSON.parse(r.text).needsContext, true);
  assert.equal(fixture.observed.args[fixture.observed.args.indexOf('--tools') + 1], '');
  assert.equal(fixture.observed.args[fixture.observed.args.indexOf('--allowedTools') + 1], '');
  assert.ok(fixture.observed.input.includes('{"needsContext":true,"reason"'));
  const codex = buildAgentCommand({ adapter: 'codex', root, purpose: 'inline-review', readOnly: true });
  assert.equal(codex[codex.indexOf('--disable', codex.indexOf('hooks')) + 1], 'shell_tool');
  assert.ok(codex.includes('read-only'));
  assert.ok(!codex.includes('workspace-write'));
  assert.throws(() => buildAgentCommand({ adapter: 'codex', root, purpose: 'inline-review', readOnly: false }));
  for (const adapter of ['antigravity', 'antigravity-sdk']) {
    const blocked = fakeProvider('');
    const result = await runAgent(
      { adapter, root, prompt: 'Review', purpose: 'inline-review', readOnly: true },
      blocked,
    );
    assert.equal(result.providerInvoked, false);
    assert.equal(result.status, 'blocked');
    assert.equal(blocked.observed.command, undefined);
  }
});

test('Opus timeout with only assistant telemetry explicitly retains missing final accounting', async () => {
  const f = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      { type: 'assistant', message: { usage: { input_tokens: 12, output_tokens: 7 } } },
    ),
    { hang: true },
  );
  f.inspectVersion = async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' });
  const r = await runAgent(
    { adapter: 'claude', model: 'claude-opus-5-5', effort: 'medium', root, prompt: 'Inspect', timeoutMs: 80 },
    f,
  );
  assert.equal(r.reason, 'timeout');
  assert.equal(r.providerInvoked, true);
  assert.equal(r.usage, null);
  assert.equal(r.usageEvidence.status, 'unknown');
  assert.equal(r.usageEvidence.terminalResultObserved, false);
  assert.equal(r.usageEvidence.reason, 'terminal_usage_missing');
});
test('a timeout after final counters preserves actual known usage without declaring completion', async () => {
  const f = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      session_id: sid,
      result: '{}',
      modelUsage: {
        'claude-opus-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 10, cacheCreationInputTokens: 3 },
      },
    }),
    { hang: true },
  );
  f.inspectVersion = async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' });
  const r = await runAgent(
    { adapter: 'claude', model: 'claude-opus-5-5', effort: 'medium', root, prompt: 'Inspect', timeoutMs: 80 },
    f,
  );
  assert.equal(r.reason, 'timeout');
  assert.equal(r.status, 'blocked');
  assert.equal(r.usage.totalBudgetTokens, 16);
  assert.equal(r.usageEvidence.status, 'complete');
  assert.equal(r.usageEvidence.terminalResultObserved, true);
});

test('Claude source reviews request native structured output without using its contract for unrelated purposes', () => {
  const source = buildAgentCommand({ adapter: 'claude', root, readOnly: true });
  const index = source.indexOf('--json-schema');
  assert.ok(index >= 0);
  const schema = JSON.parse(source[index + 1]);
  assert.equal(schema.type, 'object');
  assert.ok(schema.required.includes('findings'));
  assert.ok(schema.required.includes('reviewedFiles'));
  assert.ok(schema.required.includes('reviewedCriteria'));
  assert.ok(schema.properties.coverageLimits);
  assert.ok(schema.properties.unreviewedFiles);
  const findingProps = schema.properties.findings.items.properties;
  assert.equal(findingProps.evidence.minItems, 1);
  assert.equal(findingProps.evidence.items.minLength, 1);
  assert.equal(findingProps.evidence.items.pattern, '\\S');
  assert.equal(findingProps.reproduction.minItems, 1);
  assert.equal(findingProps.reproduction.items.minLength, 1);
  assert.equal(findingProps.reproduction.items.pattern, '\\S');
  assert.equal(schema.properties.priorFindings.items.properties.evidence.pattern, '\\S');
  for (const options of [{ readOnly: false }]) {
    const args = buildAgentCommand({ adapter: 'claude', root, ...options });
    assert.equal(args.includes('--json-schema'), false);
  }
});
test('native structured source output is used as the report without parsing surrounding commentary or inventing coverage', async () => {
  const report = {
    findings: [],
    summary: 'Synthetic structured source report.',
    reviewedFiles: ['app.mjs'],
    reviewedCriteria: [],
    unreviewed: [],
    coverageLimits: ['No real file reads in this boundary test.'],
  };
  const fixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      {
        type: 'result',
        subtype: 'success',
        session_id: sid,
        result: 'Preamble before a fenced JSON block.',
        structured_output: report,
        modelUsage: {
          model: { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        },
      },
    ),
  );
  const result = await runAgent(
    { adapter: 'claude', root, prompt: 'Synthetic source schema transport test.', readOnly: true },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.deepEqual(JSON.parse(result.text), report);
  assert.ok(fixture.observed.args.includes('--json-schema'));
  assert.equal(result.usage.accountingStatus, 'complete');
});

test('Claude visual diagnosis requests its own native schema without widening file tools', () => {
  const args = buildAgentCommand({ adapter: 'claude', root, readOnly: true, purpose: 'visual-diagnosis' });
  const index = args.indexOf('--json-schema');
  assert.ok(index >= 0);
  const schema = JSON.parse(args[index + 1]);
  assert.ok(schema.required.includes('diagnoses'));
  assert.ok(schema.required.includes('unmapped'));
  assert.equal(schema.properties.findings, undefined);
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(schema.properties.diagnoses.items.properties.anchor);
});

test('Claude edit proposals request bounded structured edits or an explicit native-context request', () => {
  const args = buildAgentCommand({ adapter: 'claude', root, readOnly: true, purpose: 'edit-proposal' }),
    i = args.indexOf('--json-schema');
  assert.ok(i >= 0, 'native repair proposals need constrained JSON transport');
  const schema = JSON.parse(args[i + 1]);
  assert.equal(schema.type, 'object');
  assert.equal(schema.properties.edits.maxItems, 8);
  assert.equal(schema.properties.edits.items.properties.expectedHash.pattern, '^[a-f0-9]{64}$');
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.oneOf, undefined);
  assert.equal(schema.anyOf, undefined);
  assert.equal(schema.allOf, undefined);
  assert.equal(schema.properties.needsNative.type, 'boolean');
  assert.equal(schema.properties.reason.maxLength, 1000);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--allowedTools') + 1], '');
});
test('structured repair transport preserves exact replacement bytes and leaves scope validation in force', async () => {
  const { parseRepairPlan } = await import('../scripts/chalko/repair-plan.mjs');
  const hash = 'a'.repeat(64),
    content = 'export const text = "quote: \\"";\n',
    report = { edits: [{ path: 'app.mjs', expectedHash: hash, content }], summary: 'Synthetic replacement.' };
  const f = fakeProvider(
    jsonl({
      type: 'result',
      subtype: 'success',
      result: '{"edits":[],"summary":"bad"}]}',
      structured_output: report,
      modelUsage: { model: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    }),
  );
  const r = await runAgent(
    { adapter: 'claude', root, readOnly: true, purpose: 'edit-proposal', prompt: 'Synthetic transport test.' },
    f,
  );
  const scope = {
    root,
    manifest: { root, files: ['app.mjs'], fileHashes: { 'app.mjs': hash } },
    allowedPaths: ['app.mjs'],
    protectedPaths: [],
  };
  assert.equal(parseRepairPlan(r.text, scope).edits[0].content, content);
  assert.throws(() => parseRepairPlan(r.text, { ...scope, protectedPaths: ['app.mjs'] }), /protected/);
  assert.throws(() => parseRepairPlan('{"edits":[],"summary":"bad"}]}', scope), /structured JSON/);
});

test('Claude combined source transport requires an explicit objective list without fabricating its values', () => {
  const expected = ['source', 'architecture', 'security'],
    args = buildAgentCommand({ adapter: 'claude', root, readOnly: true, reviewObjectives: expected });
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  assert.ok(schema.required.includes('reviewedObjectives'));
  assert.equal(schema.properties.reviewedObjectives.uniqueItems, true);
  assert.equal(
    schema.properties.reviewedObjectives.minItems,
    undefined,
    'Partial/unreviewed coverage must remain expressible and be rejected by the gate, not coerced into attestation',
  );
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  for (const reviewObjectives of [[], ['source', 'source'], ['invented'], 42])
    assert.throws(() => buildAgentCommand({ adapter: 'claude', root, reviewObjectives }), /objectives/i);
  assert.throws(
    () => buildAgentCommand({ adapter: 'claude', root, readOnly: false, reviewObjectives: expected }),
    /objectives/i,
  );
});

test('visual diagnosis transport requires an exact source hash for each mapped issue', () => {
  const args = buildAgentCommand({ adapter: 'claude', root, readOnly: true, purpose: 'visual-diagnosis' });
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]),
    item = schema.properties.diagnoses.items;
  assert.ok(item.required.includes('sourceHash'), 'Mapped diagnoses must attest the supplied source version');
  assert.equal(item.properties.sourceHash.pattern, '^[a-f0-9]{64}$');
  assert.ok(schema.required.includes('unmapped'), 'Missing evidence must retain the issue explicitly');
});

test('Claude visual review constrains UX opportunity categories separately from assessment dimensions', () => {
  const c = buildAgentCommand({ adapter: 'claude', root, purpose: 'visual-review', readOnly: true }),
    i = c.indexOf('--json-schema');
  assert.ok(i >= 0, 'Image reviews need a native structured-output contract');
  const s = JSON.parse(c[i + 1]);
  assert.ok(s.properties.assessments.items.properties.dimension.enum.includes('interaction-affordance'));
  const area = s.properties.opportunities.items.properties.area.enum;
  assert.ok(!area.includes('interaction-affordance'));
  assert.ok(area.includes('accessibility'));
  assert.deepEqual(
    s.properties.opportunities.items.required.sort(),
    [
      'imageId',
      'area',
      'priority',
      'title',
      'observation',
      'userImpact',
      'proposal',
      'verification',
      'tradeoff',
    ].sort(),
  );
  assert.ok(s.required.includes('improvementReviews'));
  assert.ok(s.required.includes('opportunities'));
  assert.equal(s.properties.reviewedFiles, undefined);
  assert.equal(c[c.indexOf('--tools') + 1], '');
  assert.ok(c.includes('--input-format'));
});

test('Claude visual review recovers full assistant JSON when StructuredOutput emits a lazy stub', async () => {
  const dims = ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'];
  const fullReport = {
    reviewedImages: ['desktop', 'mobile'],
    assessments: ['desktop', 'mobile'].flatMap(imageId =>
      dims.map(dimension => ({ imageId, dimension, status: 'pass', observation: 'Layout and readability pass.' })),
    ),
    findings: [],
    improvementReviews: ['desktop', 'mobile'].map(imageId => ({
      imageId,
      status: 'reviewed',
      observation: 'Clear hierarchy and action affordance.',
    })),
    opportunities: [],
    summary: 'All views pass.',
    limits: ['Static screenshots only.'],
  };
  const stub = {
    reviewedImages: ['desktop', 'mobile'],
    assessments: [],
    findings: [],
    improvementReviews: [],
    opportunities: [],
    summary: 'See the JSON above.',
    limits: [],
  };
  const fixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(fullReport) }] } },
      {
        type: 'result',
        subtype: 'success',
        session_id: sid,
        result: '',
        structured_output: stub,
        modelUsage: {
          'claude-sonnet-5-5': {
            inputTokens: 10,
            outputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      },
    ),
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const { createHash } = await import('node:crypto');
  const expectedHash = createHash('sha256').update(png).digest('hex');
  const result = await runAgent(
    {
      adapter: 'claude',
      root,
      purpose: 'visual-review',
      readOnly: true,
      prompt: 'Review views',
      imageInputs: [
        { id: 'desktop', data: png, expectedHash },
        { id: 'mobile', data: png, expectedHash },
      ],
    },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.deepEqual(JSON.parse(result.text), fullReport);
});

test('Claude source review keeps valid structured_output with empty priorFindings even if assistant text JSON lists priorFindings', async () => {
  const validStructured = {
    findings: [],
    summary: 'Clean structured review.',
    reviewedFiles: ['app.mjs'],
    reviewedCriteria: [],
    unreviewed: [],
    coverageLimits: [],
    priorFindings: [],
  };
  const noisyAssistant = {
    findings: [],
    summary: 'Draft discussion.',
    reviewedFiles: [],
    reviewedCriteria: [],
    unreviewed: [],
    coverageLimits: [],
    priorFindings: [{ id: 'f-1', status: 'unresolved', evidence: 'app.mjs:1 draft note' }],
  };
  const fixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(noisyAssistant) }] } },
      {
        type: 'result',
        subtype: 'success',
        session_id: sid,
        result: '',
        structured_output: validStructured,
        modelUsage: {
          'claude-sonnet-5-5': {
            inputTokens: 10,
            outputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      },
    ),
  );
  const result = await runAgent({ adapter: 'claude', root, readOnly: true, prompt: 'Review app.mjs' }, fixture);
  assert.equal(result.status, 'completed');
  assert.deepEqual(JSON.parse(result.text), validStructured);
});
