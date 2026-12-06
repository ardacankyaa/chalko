import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAntigravityLimits, probeAntigravityLimits } from '../scripts/chalko/antigravity-limits.mjs';
const now = Date.parse('2026-10-24T12:00:00Z'),
  later = '2026-10-24T17:00:00Z',
  week = '2026-10-31T12:00:00Z',
  model = 'claude-opus-5-5-medium';
const syntheticNow15 = Date.parse('2034-04-05T12:00:00Z');
const usage = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
const bucket = (id, window, fraction, reset) => ({
  id,
  name: id,
  window,
  remaining_fraction: fraction,
  reset_time: reset,
});
const payload = (five = 1, weekly = 1) => ({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  num_turns: 0,
  usage: { ...usage },
  command: {
    name: 'usage',
    data: {
      description: 'Synthetic metadata',
      groups: [
        {
          name: 'Gemini Models',
          description: '',
          buckets: [bucket('gemini-weekly', 'weekly', 0, week), bucket('gemini-5h', '5h', 0, later)],
        },
        {
          name: 'Claude and GPT models',
          description: '',
          buckets: [bucket('3p-weekly', 'weekly', weekly, week), bucket('3p-5h', '5h', five, later)],
        },
      ],
    },
  },
});
const payload15 = () => ({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  num_turns: 0,
  usage: { ...usage },
  command: {
    name: 'usage',
    data: {
      description: 'Model quota data',
      groups: [
        {
          name: 'Gemini Models',
          description: '',
          buckets: [
            {
              ...bucket('gemini-weekly', 'weekly', 0.75, '2034-04-12T12:00:00.000Z'),
              description: 'Weekly quota status',
            },
            { ...bucket('gemini-5h', '5h', 0.9, '2034-04-05T17:00:00.000Z'), description: '5h quota status' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: '',
          buckets: [
            bucket('3p-weekly', 'weekly', 0.6, '2034-04-12T12:00:00.000Z'),
            bucket('3p-5h', '5h', 0.8, '2034-04-05T17:00:00.000Z'),
          ],
        },
        {
          name: 'Gemini 4 Argon',
          description: '',
          buckets: [
            {
              id: 'gemini-argon-wtu-weekly',
              name: 'Gemini 4 Argon Weekly Limit',
              window: 'weekly',
              remaining_fraction: 0.65,
              reset_time: '2034-04-12T10:00:00.000Z',
            },
          ],
        },
      ],
    },
  },
});
test('native shared-family metadata does not mistake another model family for the selected model or authorize execution', () => {
  const r = classifyAntigravityLimits(payload(), { model, now });
  assert.equal(r.kind, 'ready');
  assert.equal(r.scope, 'shared-model-family');
  assert.deepEqual(r.bucketIds, ['3p-weekly', '3p-5h']);
  assert.equal(r.ordinaryUsageAllowed, null);
  assert.equal(r.automaticRecoveryVerified, false);
});
test('exhausted windows use the latest blocked reset, not an unrelated available weekly deadline', () => {
  assert.equal(classifyAntigravityLimits(payload(0, 1), { model, now }).retryAt, '2026-10-24T17:00:00.000Z');
  assert.equal(classifyAntigravityLimits(payload(0, 0), { model, now }).retryAt, '2026-10-31T12:00:00.000Z');
  const p = payload(0);
  p.command.data.groups[1].buckets[1].reset_time = '2026-10-24T11:59:00Z';
  assert.equal(classifyAntigravityLimits(p, { model, now }).kind, 'unknown');
});
test('missing, conflicting, expanded or inference-bearing metadata never produces a guessed recovery deadline', () => {
  const variants = [
    p => (p.num_turns = 1),
    p => (p.conversation_id = 'not-metadata'),
    p => (p.usage.input_tokens = 1),
    p => (p.command.name = 'model'),
    p => p.command.data.groups[1].buckets.pop(),
    p => p.command.data.groups[1].buckets.push(bucket('3p-other', 'daily', 0, later)),
    p => (p.command.data.groups[1].buckets[0].remaining_fraction = -1),
    p => (p.command.data.groups[1].buckets[0].reset_time = 'tomorrow'),
    p => (p.command.data.groups[1].buckets[0].reset_time = '2026-11-31T12:00:00Z'),
    p => (p.command.data.groups[1].buckets[0].reset_time = '2026-10-25T24:00:00Z'),
    p => (p.command.data.groups[1].buckets[0].description = 42),
    p => (p.command.data.groups[1].buckets[0].description = 'x'.repeat(501)),
  ];
  for (const change of variants) {
    const p = payload();
    change(p);
    const r = classifyAntigravityLimits(p, { model, now });
    assert.equal(r.kind, 'unknown');
    assert.equal(r.retryAt, null);
  }
  assert.equal(classifyAntigravityLimits(payload(), { model: 'future-opus', now }).kind, 'unknown');
  assert.equal(classifyAntigravityLimits(payload(), { now }).kind, 'unknown');
});
test('only qualified versions and advertised read-only usage builtin can trigger metadata commands', async () => {
  const commands = [],
    execute = async r => {
      commands.push(r);
      const a = r.command;
      if (a.includes('--version')) return { status: 'passed', output: '1.4.7' };
      if (a.includes('/help'))
        return {
          status: 'passed',
          output: JSON.stringify({ ...payload(), command: { name: 'help', data: { commands: [{ name: 'usage' }] } } }),
        };
      return { status: 'passed', output: JSON.stringify(payload()) };
    };
  const r = await probeAntigravityLimits({ root: process.cwd(), model, timeoutMs: 10000 }, { execute, now: () => now });
  assert.equal(r.classification.kind, 'ready');
  assert.equal(r.providerInvoked, false);
  assert.equal(commands.length, 4);
  assert.ok(commands.every(c => c.timeoutMs <= 10000));
  assert.ok(
    commands
      .filter(c => c.command.includes('--print'))
      .every(c => c.command.includes('--print-timeout') && !c.command.includes('--disable-slash-commands')),
  );
  let calls = 0;
  const old = await probeAntigravityLimits(
    { root: process.cwd(), model },
    {
      execute: async () => {
        calls++;
        return { status: 'passed', output: '1.2.5' };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(old.classification.kind, 'unknown');
});
test('v1.5.3 uses the documented read-only usage command directly and leaves Argon attribution unknown', async () => {
  const commands = [],
    execute = async request => {
      commands.push(request);
      if (request.command.includes('--version')) return { status: 'passed', output: '1.5.3' };
      return { status: 'passed', output: JSON.stringify(payload15()) };
    };
  const r = await probeAntigravityLimits(
    { root: process.cwd(), model: 'gemini-4-argon-max', timeoutMs: 60000 },
    { execute, now: () => syntheticNow15 },
  );
  assert.equal(r.version, '1.5.3');
  assert.equal(r.providerInvoked, false);
  assert.equal(r.snapshot.version, '1.5.3');
  assert.equal(r.classification.kind, 'unknown');
  assert.equal(r.classification.reason, 'model_bucket_attribution_unavailable');
  assert.equal(r.snapshot.groups[2].buckets[0].id, 'gemini-argon-wtu-weekly');
  assert.equal(r.snapshot.groups[2].buckets[0].resetAt, '2034-04-12T10:00:00.000Z');
  assert.deepEqual(
    commands.map(c => c.command.slice(1)),
    [['--version'], ['--print', '/usage', '--output-format', 'json', '--print-timeout', '30s'], ['--version']],
  );
  assert.ok(commands[1].timeoutMs > 10000 && commands[1].timeoutMs <= 35000);
  assert.ok(commands.every(c => c.timeoutMs <= 60000));
  const gemini = classifyAntigravityLimits(payload15(), { model: 'gemini-3.8-flash-high', now: syntheticNow15 });
  assert.equal(gemini.kind, 'ready');
  assert.deepEqual(gemini.bucketIds, ['gemini-weekly', 'gemini-5h']);
  for (const modelId of [
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
  ]) {
    const g4 = classifyAntigravityLimits(payload15(), { model: modelId, now: syntheticNow15 });
    assert.equal(g4.kind, 'ready', modelId);
    assert.equal(g4.family, 'gemini', modelId);
    assert.deepEqual(g4.bucketIds, ['gemini-weekly', 'gemini-5h']);
  }
  for (const argonId of ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high']) {
    assert.equal(
      classifyAntigravityLimits(payload15(), { model: argonId, now: syntheticNow15 }).reason,
      'model_bucket_attribution_unavailable',
    );
  }
});
test('v1.5.3 metadata rejects inference-bearing or nonzero usage receipts', async () => {
  for (const [change, expected] of [
    [p => (p.num_turns = 1), true],
    [
      p => {
        p.usage.input_tokens = 1;
        p.usage.total_tokens = 1;
      },
      null,
    ],
  ]) {
    const commands = [],
      receipt = payload15();
    change(receipt);
    const r = await probeAntigravityLimits(
      { root: process.cwd(), model: 'gemini-3.8-flash-high', timeoutMs: 60000 },
      {
        execute: async request => {
          commands.push(request.command);
          return {
            status: 'passed',
            output: request.command.includes('--version') ? '1.5.3' : JSON.stringify(receipt),
          };
        },
        now: () => syntheticNow15,
      },
    );
    assert.equal(r.providerInvoked, expected);
    assert.equal(r.snapshot, null);
    assert.equal(r.classification.kind, 'unknown');
    assert.equal(
      commands.some(command => command.includes('/help')),
      false,
    );
  }
});
test('v1.5.3 metadata runner and CLI timeouts stay within the caller deadline', async () => {
  const commands = [],
    execute = async request => {
      commands.push(request);
      if (request.command.includes('--version')) await new Promise(resolve => setTimeout(resolve, 20));
      return {
        status: 'passed',
        output: request.command.includes('--version') ? '1.5.3' : JSON.stringify(payload15()),
      };
    };
  const r = await probeAntigravityLimits(
    { root: process.cwd(), model: 'gemini-3.8-flash-high', timeoutMs: 2000 },
    { execute, now: () => syntheticNow15 },
  );
  assert.ok(['ready', 'unknown'].includes(r.classification.kind));
  assert.ok(commands.every(c => c.timeoutMs <= 2000));
  const usageCall = commands.find(c => c.command.includes('/usage'));
  assert.ok(usageCall);
  assert.equal(usageCall.command.at(-1), '1s');
  assert.ok(usageCall.timeoutMs < commands[0].timeoutMs);
});
test('v1.5.3 does not send a one-second print command into a subsecond caller deadline', async () => {
  const commands = [],
    execute = async request => {
      commands.push(request);
      return { status: 'passed', output: '1.5.3' };
    };
  const r = await probeAntigravityLimits(
    { root: process.cwd(), model: 'gemini-3.8-flash-high', timeoutMs: 500 },
    { execute, now: () => syntheticNow15 },
  );
  assert.equal(r.providerInvoked, false);
  assert.equal(r.snapshot, null);
  assert.equal(r.classification.kind, 'unknown');
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].command.slice(1), ['--version']);
});
test('an unreceipted v1.5.3 usage dispatch keeps provider invocation unknown', async () => {
  const commands = [],
    execute = async request => {
      commands.push(request.command);
      if (request.command.includes('--version')) return { status: 'passed', output: '1.5.3' };
      throw Error('native process launch failed');
    };
  const r = await probeAntigravityLimits(
    { root: process.cwd(), model: 'gemini-3.8-flash-high', timeoutMs: 60000 },
    { execute, now: () => syntheticNow15 },
  );
  assert.equal(r.providerInvoked, null);
  assert.equal(r.snapshot, null);
  assert.equal(r.classification.kind, 'unknown');
  assert.deepEqual(
    commands.map(command => command.slice(1)),
    [['--version'], ['--print', '/usage', '--output-format', 'json', '--print-timeout', '30s']],
  );
});
test('an executable change during metadata probing invalidates the observation', async () => {
  let versions = 0;
  const execute = async r => {
    if (r.command.includes('--version')) return { status: 'passed', output: ++versions === 1 ? '1.4.7' : '1.4.8' };
    return {
      status: 'passed',
      output: JSON.stringify(
        r.command.includes('/help')
          ? { ...payload(), command: { name: 'help', data: { commands: [{ name: 'usage' }] } } }
          : payload(),
      ),
    };
  };
  const r = await probeAntigravityLimits({ root: process.cwd(), model }, { execute, now: () => now });
  assert.equal(r.classification.kind, 'unknown');
  assert.equal(r.snapshot, null);
});
